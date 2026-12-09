import { Router, type Response } from "express";
import type { ArtifactName, Run } from "@infinite-arms/shared";
import type { FactoryStore, Orchestrator, RunEventRecord, StartRunOptions } from "../contracts.js";
import { cleanEventData } from "../store/redact.js";
import { FactoryHttpError } from "./errors.js";
import { bodyFields, invalidBody, oneOf } from "./validation.js";

const artifacts: ArtifactName[] = ["plan", "diff", "verification", "verdict", "pr_preview"];

/** Open SSE run streams, so shutdown can end them instead of waiting on heartbeats. */
const openStreams = new Set<() => void>();

/** Ends every open run event stream. Returns how many were closed. */
export function endAllRunStreams(): number {
  const count = openStreams.size;
  for (const finish of [...openStreams]) finish();
  return count;
}

export function runRoutes(store: FactoryStore, orchestrator: Orchestrator): Router {
  const router = Router();
  const needRun = (id: string): Run => {
    const run = store.getRun(id);
    if (!run) throw new FactoryHttpError(404, "not_found", "Run not found.");
    return run;
  };

  router.post("/cards/:cardId/runs", (req, res, next) => {
    const cardId = req.params.cardId;
    if (!store.getCard(cardId)) throw new FactoryHttpError(404, "not_found", "Card not found.");
    const body = bodyFields(req.body, ["mode", "dryRun", "publishPr"]);
    const options: StartRunOptions = {};
    if (body.mode !== undefined) options.mode = oneOf(body.mode, ["plan", "build", "full"] as const, "run mode");
    for (const field of ["dryRun", "publishPr"] as const) {
      const value = body[field];
      if (value === undefined) continue;
      if (typeof value !== "boolean") invalidBody(`${field} must be a boolean.`);
      options[field] = value;
    }
    void orchestrator.startRun(cardId, options).then((run) => {
      res.status(run.status === "queued" ? 202 : 201).json({ run });
    }).catch((error: unknown) => {
      // The orchestrator owns stale-run recovery and reports public domain errors.
      if (error instanceof Error && error.name === "OrchestratorError" && "status" in error &&
        "code" in error && typeof error.status === "number" && typeof error.code === "string" &&
        error.status >= 400 && error.status < 500) {
        next(new FactoryHttpError(error.status, error.code, error.message));
      } else {
        next(error);
      }
    });
  });

  router.get("/runs/:runId", (req, res) => {
    const run = needRun(req.params.runId);
    res.json({ run, artifacts: orchestrator.getRunArtifacts(run.id) });
  });

  router.get("/runs/:runId/artifacts/:name", (req, res) => {
    const run = needRun(req.params.runId);
    const name = artifacts.find((artifact) => artifact === req.params.name);
    const artifact = name ? orchestrator.readArtifact(run.id, name) : null;
    if (artifact === null) throw new FactoryHttpError(404, "not_found", "Artifact not found.");
    res.type(name === "verification" ? "text/plain" : "text/markdown").send(artifact);
  });

  router.post("/runs/:runId/cancel", (req, res) => {
    bodyFields(req.body, []);
    const run = needRun(req.params.runId);
    if (!orchestrator.cancelRun(run.id)) {
      throw new FactoryHttpError(409, "run_not_active", "This run has already finished.");
    }
    res.json({ run: needRun(run.id) });
  });

  router.get("/runs/:runId/events", (req, res) => {
    const run = needRun(req.params.runId);
    const header = req.get("Last-Event-ID") ?? "";
    const cursor = /^\d+$/.test(header) && Number.isSafeInteger(Number(header)) ? Number(header) : 0;
    streamRun(store, orchestrator, run.id, cursor, res);
  });

  return router;
}

function streamRun(store: FactoryStore, orchestrator: Orchestrator, runId: string, cursor: number, res: Response): void {
  res.set({
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    "X-Accel-Buffering": "no"
  });
  res.flushHeaders();

  let lastSeq = cursor;
  let replaying = true;
  let closed = false;
  let unsubscribe: (() => void) | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const buffered: RunEventRecord[] = [];

  const cleanUp = () => {
    closed = true;
    openStreams.delete(finish);
    unsubscribe?.();
    unsubscribe = undefined;
    clearInterval(heartbeat);
  };
  function finish() {
    cleanUp();
    if (!res.writableEnded) res.end();
  }
  openStreams.add(finish);
  const send = (entry: RunEventRecord) => {
    if (closed) return;
    if (entry.seq > lastSeq) {
      lastSeq = entry.seq;
      res.write(`id: ${entry.seq}\nevent: ${entry.event}\ndata: ${JSON.stringify(cleanEventData(entry.event, entry.data))}\n\n`);
    }
    if (entry.event === "done") finish();
  };

  res.once("close", cleanUp);
  unsubscribe = orchestrator.subscribe(runId, (entry) => {
    if (replaying) buffered.push(entry);
    else send(entry);
  });

  for (const entry of store.listRunEvents(runId)) send(entry);
  replaying = false;
  for (const entry of buffered.sort((a, b) => a.seq - b.seq)) send(entry);
  if (!closed) {
    heartbeat = setInterval(() => res.write(": ping\n\n"), 15_000);
    heartbeat.unref();
  }
}
