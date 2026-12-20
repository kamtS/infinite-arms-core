import { createHash, randomBytes, randomUUID } from "node:crypto";
import express, { type RequestHandler } from "express";
import type { FactoryStore, WorkerRecord } from "../contracts.js";
import { FactoryHttpError } from "./errors.js";
import { bodyFields, invalidBody, text } from "./validation.js";

const PROTOCOL = 1;
const LEASE_SECONDS = 90;
const ENROLMENT_MS = 15 * 60 * 1000;
const hash = (token: string) => createHash("sha256").update(token).digest("hex");
const token = () => randomBytes(32).toString("base64url");

function capabilities(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalidBody("Provide worker capabilities.");
  const fields = value as Record<string, unknown>;
  if (fields.protocol !== PROTOCOL) throw new FactoryHttpError(426, "unsupported_protocol", "Worker protocol 1 is required.");
  if (!Array.isArray(fields.providers) || !Array.isArray(fields.roles) || !Array.isArray(fields.products)) {
    invalidBody("Capabilities need providers, roles and products arrays.");
  }
  const capacity = fields.capacity;
  const maxConcurrentRuns = capacity && typeof capacity === "object" && !Array.isArray(capacity)
    ? (capacity as Record<string, unknown>).maxConcurrentRuns : null;
  if (!Number.isInteger(maxConcurrentRuns) || (maxConcurrentRuns as number) < 1) {
    invalidBody("Capacity needs a positive maxConcurrentRuns.");
  }
  return fields;
}

function requireWorker(store: FactoryStore): RequestHandler {
  return (req, res, next) => {
    const match = /^Bearer\s+(\S+)\s*$/i.exec(req.get("authorization") ?? "");
    const worker = match ? store.getWorkerByTokenHash(hash(match[1]!)) : null;
    if (!worker) {
      next(new FactoryHttpError(401, "unauthorized", "Send a valid worker token."));
      return;
    }
    res.locals.worker = worker;
    next();
  };
}

export function workerRoutes(store: FactoryStore) {
  const worker = express.Router();
  const admin = express.Router();

  worker.post("/enrol", (req, res) => {
    const body = bodyFields(req.body, ["token", "name", "capabilities"]);
    const enrolmentToken = text(body.token, "enrolment token");
    const name = text(body.name, "worker name").trim();
    if (!name || name.length > 80) invalidBody("Worker name must be 1 to 80 characters.");
    const record: WorkerRecord = {
      id: randomUUID(), name, capabilities: capabilities(body.capabilities),
      enrolledAt: new Date().toISOString(), lastHeartbeatAt: null, revokedAt: null
    };
    const workerToken = token();
    if (!store.enrolWorker(hash(enrolmentToken), record, hash(workerToken))) {
      throw new FactoryHttpError(401, "invalid_enrolment", "Enrolment token is invalid or expired.");
    }
    res.status(201).json({ protocol: PROTOCOL, workerId: record.id, token: workerToken });
  });

  worker.use(requireWorker(store));
  worker.post("/heartbeat", (req, res) => {
    const body = bodyFields(req.body, ["workerId", "capabilities", "activeRunIds"]);
    const caller = res.locals.worker as WorkerRecord;
    if (body.workerId !== caller.id) throw new FactoryHttpError(403, "worker_mismatch", "Worker ID does not match token.");
    if (body.activeRunIds !== undefined && (!Array.isArray(body.activeRunIds) ||
      !body.activeRunIds.every((id) => typeof id === "string"))) invalidBody("activeRunIds must be strings.");
    const updated = store.heartbeatWorker(caller.id, capabilities(body.capabilities));
    if (!updated) throw new FactoryHttpError(401, "unauthorized", "Worker has been revoked.");
    store.extendLeases(caller.id, LEASE_SECONDS);
    res.json({ protocol: PROTOCOL, lastHeartbeatAt: updated.lastHeartbeatAt, cancelRunIds: [] });
  });

  worker.post("/claim", (req, res) => {
    bodyFields(req.body, ["workerId"]);
    const caller = res.locals.worker as WorkerRecord;
    if (req.body?.workerId !== caller.id) throw new FactoryHttpError(403, "worker_mismatch", "Worker ID does not match token.");
    const lease = store.claimRun(caller.id, LEASE_SECONDS);
    if (!lease) {
      res.status(204).end();
      return;
    }
    const { run } = lease;
    res.json({
      protocol: PROTOCOL, runId: run.id, leaseId: lease.leaseId, leaseExpiresAt: lease.leaseExpiresAt,
      mode: run.mode, dryRun: run.dryRun, branch: run.branch,
      product: { slug: run.productSlug, baseSha: run.baseSha }, cardId: run.cardId, route: run.route
    });
  });

  admin.post("/enrolments", (req, res) => {
    bodyFields(req.body, []);
    const enrolmentToken = token();
    const expiresAt = new Date(Date.now() + ENROLMENT_MS).toISOString();
    store.createWorkerEnrolment(hash(enrolmentToken), expiresAt);
    res.status(201).json({ protocol: PROTOCOL, token: enrolmentToken, expiresAt });
  });
  admin.get("/", (_req, res) => res.json({ workers: store.listWorkers() }));
  admin.post("/:id/revoke", (req, res) => {
    bodyFields(req.body, []);
    if (!store.revokeWorker(req.params.id)) throw new FactoryHttpError(404, "worker_not_found", "Active worker not found.");
    res.status(204).end();
  });
  return { worker, admin };
}
