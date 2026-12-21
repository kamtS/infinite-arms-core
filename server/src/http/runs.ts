import { Router, type Response } from "express";
import { isActiveRunStatus, type ArtifactName, type Run } from "@infinite-arms/shared";
import type { FactoryStore, Orchestrator, RunEventRecord, StartRunOptions } from "../contracts.js";
import { cleanEventData, redactTokens } from "../store/redact.js";
import { asyncRoute, FactoryHttpError, notFound } from "./errors.js";
import { bodyFields, invalidBody, oneOf, shaText } from "./validation.js";

const artifacts: ArtifactName[] = ["plan", "diff", "verification", "verdict", "pr_preview"];

/** Open SSE run streams, so shutdown can end them instead of waiting on heartbeats. */
const openStreams = new Set<() => void>();

/** Ends every open run event stream. Returns how many were closed. */
export function endAllRunStreams(): number {
  const count = openStreams.size;
  for (const finish of [...openStreams]) finish();
  return count;
}

export function runRoutes(store: FactoryStore, orchestrator: Orchestrator, workersEnabled = false): Router {
  const router = Router();
  const needRun = (id: string): Run => store.getRun(id) ?? notFound("Run");

  router.post("/cards/:cardId/runs", asyncRoute<{ cardId: string }>(async (req, res) => {
    const cardId = req.params.cardId;
    if (!store.getCard(cardId)) notFound("Card");
    const body = bodyFields(req.body, ["mode", "dryRun", "publishPr", "remote", "baseSha"]);
    const options: StartRunOptions = {};
    if (body.mode !== undefined) options.mode = oneOf(body.mode, ["plan", "build", "full"] as const, "run mode");
    for (const field of ["dryRun", "publishPr", "remote"] as const) {
      const value = body[field];
      if (value === undefined) continue;
      if (typeof value !== "boolean") invalidBody(`${field} must be a boolean.`);
      options[field] = value;
    }
    if (body.baseSha !== undefined) {
      if (!options.remote) invalidBody("baseSha is only accepted for remote runs.");
      options.baseSha = shaText(body.baseSha, "base SHA");
    }
    if (options.remote && !workersEnabled) {
      throw new FactoryHttpError(409, "workers_disabled", "Remote workers are not enabled on this coordinator.");
    }
    const run = await orchestrator.startRun(cardId, options);
    res.status(run.status === "queued" ? 202 : 201).json({ run });
  }));

  router.get("/runs/:runId", (req, res) => {
    if (workersEnabled) store.expireLeases();
    const run = needRun(req.params.runId);
    res.json({ run, artifacts: orchestrator.getRunArtifacts(run.id) });
  });

  router.get("/runs/:runId/artifacts/:name", (req, res) => {
    const run = needRun(req.params.runId);
    const name = artifacts.find((artifact) => artifact === req.params.name);
    const artifact = name ? orchestrator.readArtifact(run.id, name) : null;
    if (artifact === null) notFound("Artifact");
    res.type(name === "verification" ? "text/plain" : "text/markdown").send(artifact);
  });

  router.post("/runs/:runId/cancel", (req, res) => {
    bodyFields(req.body, []);
    const run = needRun(req.params.runId);
    if (!isActiveRunStatus(run.status)) {
      throw new FactoryHttpError(409, "run_not_active", "This run has already finished.");
    }
    const remote = store.requestRunCancel(run.id);
    if (remote === "cancelled" || remote === "requested") {
      res.status(remote === "cancelled" ? 200 : 202).json({ run: needRun(run.id) });
      return;
    }
    if (remote === "not_active") {
      throw new FactoryHttpError(409, "run_not_active", "This run has already finished.");
    }
    if (!orchestrator.cancelRun(run.id)) {
      throw new FactoryHttpError(409, "run_not_local", "Cancel this run from the process that started it.");
    }
    res.json({ run: needRun(run.id) });
  });

  router.get("/runs/:runId/events", (req, res) => {
    const run = needRun(req.params.runId);
    const header = req.get("Last-Event-ID") ?? "";
    const cursor = /^\d+$/.test(header) && Number.isSafeInteger(Number(header)) ? Number(header) : 0;
    streamRun(store, orchestrator, run.id, cursor, res, workersEnabled);
  });

  return router;
}

function streamRun(
  store: FactoryStore, orchestrator: Orchestrator, runId: string, cursor: number, res: Response, workersEnabled = false
): void {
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
  let poll: ReturnType<typeof setInterval> | undefined;
  const buffered: RunEventRecord[] = [];

  const cleanUp = () => {
    closed = true;
    openStreams.delete(finish);
    unsubscribe?.();
    unsubscribe = undefined;
    clearInterval(poll);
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

  // CLI and daemon events are written to SQLite by another process, outside
  // this orchestrator's subscription. Read status first so completion cannot
  // race ahead of the last persisted events.
  function catchUp(afterSeq: number) {
    if (workersEnabled) store.expireLeases();
    const run = store.getRun(runId);
    if (!run) return finish();
    for (const entry of store.listRunEvents(runId, afterSeq)) send(entry);
    if (!closed && !isActiveRunStatus(run.status)) {
      // A shutdown may have persisted terminal status just before writing the final event.
      const { status, verdict, prUrl } = run;
      const error = run.error ? redactTokens(run.error) : null;
      res.write(`event: done\ndata: ${JSON.stringify({ status, verdict, error, prUrl })}\n\n`);
      finish();
    }
  }

  // Include the cursor entry in case it was the terminal event. send() deduplicates.
  catchUp(Math.max(0, cursor - 1));
  replaying = false;
  for (const entry of buffered.sort((a, b) => a.seq - b.seq)) send(entry);
  if (!closed) {
    let ticks = 0;
    poll = setInterval(() => {
      try {
        catchUp(lastSeq);
        if (!closed && ++ticks % 15 === 0) res.write(": ping\n\n");
      } catch {
        // Let the client reconnect with Last-Event-ID after a transient read error.
        finish();
      }
    }, 1_000);
    poll.unref();
  }
}
