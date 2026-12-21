import { createHash, randomBytes, randomUUID } from "node:crypto";
import express, { type RequestHandler } from "express";
import type { RunStatus } from "@infinite-arms/shared";
import { redactTokens } from "../store/redact.js";
import type { FactoryStore, WorkerRecord } from "../contracts.js";
import { FactoryHttpError } from "./errors.js";
import { bodyFields, invalidBody, oneOf, text } from "./validation.js";

const PROTOCOL = 1;
const LEASE_SECONDS = 90;
const PROGRESS_STATUSES = ["planning", "building", "verifying", "reviewing"] as const satisfies readonly RunStatus[];
const RESULT_STATUSES = ["planned", "pr_ready", "failed", "blocked"] as const satisfies readonly RunStatus[];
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
    store.transaction(() => {
      store.expireLeases();
      store.extendLeases(caller.id, LEASE_SECONDS);
    });
    res.json({ protocol: PROTOCOL, lastHeartbeatAt: updated.lastHeartbeatAt, cancelRunIds: store.listCancelRequests(caller.id) });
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
    const card = store.getCard(run.cardId)!;
    const manifest = store.getProduct(run.productSlug)!.manifest;
    res.json({
      protocol: PROTOCOL, runId: run.id, leaseId: lease.leaseId, leaseExpiresAt: lease.leaseExpiresAt,
      mode: run.mode, dryRun: run.dryRun, branch: run.branch,
      product: { slug: run.productSlug, baseSha: run.baseSha },
      card: { id: card.id, kind: card.kind, title: card.title, body: card.body, paths: card.paths },
      route: run.route,
      rules: { protected: manifest.rules.protected, denyCommands: manifest.rules.denyCommands, verify: manifest.verify }
    });
  });

  const leaseLost = () => new FactoryHttpError(409, "lease_lost", "This run is no longer leased to this worker.");

  worker.post("/runs/:id/progress", (req, res) => {
    const body = bodyFields(req.body, ["leaseId", "seq", "events", "status"]);
    const caller = res.locals.worker as WorkerRecord;
    if (!Number.isInteger(body.seq) || (body.seq as number) < 1) invalidBody("seq must be a positive integer.");
    if (!Array.isArray(body.events) || body.events.length > 200) invalidBody("Send up to 200 events.");
    const events = body.events.map((event): Record<string, unknown> => {
      const fields = bodyFields(event, ["role", "stream", "text", "at"]);
      return { ...fields, text: text(fields.text, "event text", true) };
    });
    const status = body.status === undefined ? null : oneOf(body.status, PROGRESS_STATUSES, "status");
    const outcome = store.recordWorkerProgress(
      caller.id, req.params.id, text(body.leaseId, "lease ID"), body.seq as number, events, status, LEASE_SECONDS
    );
    if (outcome.outcome === "lease_lost") throw leaseLost();
    if (outcome.outcome === "seq_gap") {
      res.status(409).json({ error: { code: "seq_gap", message: "Resend from the next sequence.", lastSeq: outcome.lastSeq } });
      return;
    }
    res.json({ protocol: PROTOCOL, lastSeq: outcome.lastSeq, cancel: store.listCancelRequests(caller.id).includes(req.params.id) });
  });

  worker.post("/runs/:id/result", (req, res) => {
    const body = bodyFields(req.body, ["resultId", "leaseId", "status", "verdict", "headSha", "baseSha", "error"]);
    const caller = res.locals.worker as WorkerRecord;
    const verdict = body.verdict === null || body.verdict === undefined ? null : oneOf(body.verdict, ["PASS", "FAIL"] as const, "verdict");
    const headSha = body.headSha === null || body.headSha === undefined ? null : text(body.headSha, "head SHA");
    const error = body.error === null || body.error === undefined ? null : text(body.error, "error", true).slice(0, 2_000);
    const outcome = store.recordWorkerResult(
      caller.id, req.params.id, text(body.leaseId, "lease ID"), text(body.resultId, "result ID"), {
        status: oneOf(body.status, RESULT_STATUSES, "status"), verdict, headSha, baseSha: text(body.baseSha, "base SHA"),
        error: error === null ? null : redactTokens(error)
      }
    );
    if (outcome === "stale_result") throw new FactoryHttpError(409, "stale_result", "This result was not accepted and changed nothing.");
    res.json({ protocol: PROTOCOL, recorded: outcome === "accepted" });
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
