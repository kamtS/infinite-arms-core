import { createHash, randomBytes, randomUUID } from "node:crypto";
import express, { type Request, type RequestHandler, type Response } from "express";
import { isActiveRunStatus, type ArtifactName, type RunStatus } from "@infinite-arms/shared";
import { planDigest, planScopeDigest } from "../orchestrator/artifacts.js";
import { planBlocksWork, planScopeBlockReason } from "../orchestrator/plan-scope.js";
import { evaluatePaths } from "../orchestrator/protect.js";
import { kindPrefix } from "../orchestrator/state.js";
import { parseVerdict } from "../orchestrator/verdict.js";
import { redactTokens } from "../store/redact.js";
import type { FactoryStore, GithubGateway, Orchestrator, WorkerRecord } from "../contracts.js";
import { asyncRoute, FactoryHttpError } from "./errors.js";
import { createSlidingWindowLimiter, type SlidingWindowLimiter } from "./rate-limit.js";
import { bodyFields, invalidBody, oneOf, shaText, strings, text } from "./validation.js";

const PROTOCOL = 1;
const LEASE_SECONDS = 90;
const ARTIFACT_NAMES = ["plan", "diff", "verification", "verdict", "pr_preview"] as const satisfies readonly ArtifactName[];
const PROGRESS_STATUSES = ["planning", "building", "verifying", "reviewing"] as const satisfies readonly RunStatus[];
const RESULT_STATUSES = ["planned", "pr_ready", "failed", "blocked"] as const satisfies readonly RunStatus[];
const ENROLMENT_MS = 15 * 60 * 1000;
const DEFAULT_ENROL_LIMIT = 10;
const DEFAULT_CLAIM_LIMIT = 120;
const DEFAULT_AUTH_FAIL_LIMIT = 20;
const DEFAULT_RATE_WINDOW_MS = 60_000;
const MAX_PR_BODY_CHARS = 65_000;
const hash = (token: string) => createHash("sha256").update(token).digest("hex");
const token = () => randomBytes(32).toString("base64url");

function truncatePrBody(body: string, maxChars = MAX_PR_BODY_CHARS): string {
  if (body.length <= maxChars) return body;
  const marker = "\n…[truncated]\n";
  const tailMatch = /\n<!-- factory:card=[^\n]+ -->$/.exec(body);
  const tail = tailMatch ? tailMatch[0] : "";
  const headBudget = Math.max(0, maxChars - marker.length - tail.length);
  return `${body.slice(0, headBudget)}${marker}${tail}`;
}

export interface WorkerRateLimitOptions {
  enrolMax?: number;
  enrolWindowMs?: number;
  claimMax?: number;
  claimWindowMs?: number;
  authFailMax?: number;
  authFailWindowMs?: number;
}

function clientIpKey(req: Request): string {
  return `ip:${req.ip || req.socket.remoteAddress || "unknown"}`;
}

function rateLimitedError(res: Response, retryAfterSeconds: number, message: string): FactoryHttpError {
  res.setHeader("Retry-After", String(retryAfterSeconds));
  return new FactoryHttpError(429, "rate_limited", message);
}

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

function requireWorker(store: FactoryStore, authFailLimiter: SlidingWindowLimiter): RequestHandler {
  return (req, res, next) => {
    const ip = clientIpKey(req);
    const now = Date.now();
    if (authFailLimiter.isLimited(ip, now)) {
      next(rateLimitedError(res, authFailLimiter.retryAfterSeconds(ip, now), "Too many failed worker authentication attempts. Try again shortly."));
      return;
    }
    const match = /^Bearer\s+(\S+)\s*$/i.exec(req.get("authorization") ?? "");
    const worker = match ? store.getWorkerByTokenHash(hash(match[1]!)) : null;
    if (!worker) {
      authFailLimiter.record(ip, now);
      next(new FactoryHttpError(401, "unauthorized", "Send a valid worker token."));
      return;
    }
    res.locals.worker = worker;
    next();
  };
}

export function workerRoutes(
  store: FactoryStore,
  orchestrator?: Orchestrator,
  rateLimits: WorkerRateLimitOptions = {},
  github?: GithubGateway
) {
  const canPublishPr = Boolean(github && github.mode !== "demo" && typeof github.createDraftPr === "function");
  const worker = express.Router();
  const admin = express.Router();
  const syncLabelsQuietly = async (productSlug: string, cardId: string, runId: string, expectedColumn: string) => {
    if (!github) return;
    const product = store.getProduct(productSlug);
    const card = store.getCard(cardId);
    if (!product || !card || card.column !== expectedColumn) return;
    try {
      const labelSync = await github.syncCardLabels(product.manifest, card);
      if (store.getCard(cardId)?.column === expectedColumn) store.updateCard(cardId, { labelSync });
    } catch (err) {
      const detail = redactTokens(err instanceof Error ? err.message : String(err)).slice(0, 300);
      store.appendRunEvent(runId, "log", { role: "factory", stream: "stderr", text: `Label sync skipped: ${detail}\n` });
    }
  };
  const enrolLimiter = createSlidingWindowLimiter(
    rateLimits.enrolMax ?? DEFAULT_ENROL_LIMIT,
    rateLimits.enrolWindowMs ?? DEFAULT_RATE_WINDOW_MS
  );
  const claimLimiter = createSlidingWindowLimiter(
    rateLimits.claimMax ?? DEFAULT_CLAIM_LIMIT,
    rateLimits.claimWindowMs ?? DEFAULT_RATE_WINDOW_MS
  );
  const authFailLimiter = createSlidingWindowLimiter(
    rateLimits.authFailMax ?? DEFAULT_AUTH_FAIL_LIMIT,
    rateLimits.authFailWindowMs ?? DEFAULT_RATE_WINDOW_MS,
    { onTableFull: "evict_oldest" }
  );

  worker.post("/enrol", (req, res) => {
    const ip = clientIpKey(req);
    const now = Date.now();
    if (authFailLimiter.isLimited(ip, now)) {
      throw rateLimitedError(res, authFailLimiter.retryAfterSeconds(ip, now), "Too many failed worker authentication attempts. Try again shortly.");
    }
    if (!enrolLimiter.allow(ip, now)) {
      throw rateLimitedError(res, enrolLimiter.retryAfterSeconds(ip, now), "Too many worker enrolment attempts. Try again shortly.");
    }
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
      authFailLimiter.record(ip, now);
      throw new FactoryHttpError(401, "invalid_enrolment", "Enrolment token is invalid or expired.");
    }
    res.status(201).json({ protocol: PROTOCOL, workerId: record.id, token: workerToken });
  });

  worker.use(requireWorker(store, authFailLimiter));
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
    const caller = res.locals.worker as WorkerRecord;
    const claimKey = `worker:${caller.id}`;
    const now = Date.now();
    if (!claimLimiter.allow(claimKey, now)) {
      throw rateLimitedError(res, claimLimiter.retryAfterSeconds(claimKey, now), "Too many claim requests. Back off and retry shortly.");
    }
    bodyFields(req.body, ["workerId"]);
    if (req.body?.workerId !== caller.id) throw new FactoryHttpError(403, "worker_mismatch", "Worker ID does not match token.");
    while (true) {
      const lease = store.claimRun(caller.id, LEASE_SECONDS);
      if (!lease) {
        res.status(204).end();
        return;
      }
      const { run } = lease;
      const card = store.getCard(run.cardId)!;
      const manifest = store.getProduct(run.productSlug)!.manifest;
      if (lease.planScopeDigest && planScopeDigest(card, manifest) !== lease.planScopeDigest) {
        store.failClaimedRun(
          caller.id, run.id, lease.leaseId, "blocked",
          "Card scope changed during the run. Generate a fresh Plan Card."
        );
        continue;
      }
      const pathAudit = evaluatePaths(card.paths, manifest.rules.protected);
      if (pathAudit.denied.length || (pathAudit.planOnly.length && run.mode !== "plan")) {
        const hit = pathAudit.denied[0] ?? pathAudit.planOnly[0]!;
        store.failClaimedRun(
          caller.id, run.id, lease.leaseId, "blocked",
          `Protected path is off limits: ${hit.path} — ${hit.reason}`
        );
        continue;
      }
      let approvedPlan: { runId: string; sha256: string; content: string } | null = null;
      if (lease.approvedPlan) {
        let content: string | null = null;
        try {
          content = orchestrator?.readArtifact(lease.approvedPlan.runId, "plan") ?? null;
        } catch {
          content = null;
        }
        const planRun = store.getRun(lease.approvedPlan.runId);
        const intact = Boolean(
          content &&
          card.planRunId === lease.approvedPlan.runId &&
          planRun?.planDigest &&
          hash(content) === lease.approvedPlan.sha256 &&
          planRun.planDigest === planDigest(card, manifest, content)
        );
        if (!intact) {
          store.failClaimedRun(
            caller.id, run.id, lease.leaseId, "blocked",
            "The approved Plan Card is missing or changed. Generate and approve a fresh plan."
          );
          continue;
        }
        approvedPlan = { runId: lease.approvedPlan.runId, sha256: lease.approvedPlan.sha256, content: content! };
      }
      const phases = run.mode === "plan"
        ? ["planning"]
        : run.mode === "build"
          ? ["building", "verifying", "reviewing"]
          : manifest.rules.requirePlanApproval && !approvedPlan
            ? ["planning"]
            : approvedPlan
              ? ["building", "verifying", "reviewing"]
              : ["planning", "building", "verifying", "reviewing"];
      const boardVerify = store.getBoard(card.productSlug, card.boardId)?.verify ?? [];
      const publishPr = canPublishPr && Boolean(lease.publishPr) && phases.includes("building") &&
        run.route.builder.provider !== "demo";
      res.json({
        protocol: PROTOCOL, runId: run.id, leaseId: lease.leaseId, leaseExpiresAt: lease.leaseExpiresAt,
        mode: run.mode, dryRun: run.dryRun, publishPr, branch: run.branch, phases,
        product: { slug: run.productSlug, repo: manifest.product.repo, baseRef: manifest.product.defaultBranch, baseSha: run.baseSha },
        card: { id: card.id, boardId: card.boardId, kind: card.kind, title: card.title, body: card.body, paths: card.paths },
        approvedPlan,
        route: run.route,
        rules: {
          protected: manifest.rules.protected,
          denyCommands: manifest.rules.denyCommands,
          verify: manifest.verify,
          boardVerify,
          ...(manifest.rules.maxPlanSize ? { maxPlanSize: manifest.rules.maxPlanSize } : {})
        }
      });
      return;
    }
  });

  const leaseLost = () => new FactoryHttpError(409, "lease_lost", "This run is no longer leased to this worker.");

  worker.get("/runs/:id/control", (req, res) => {
    const caller = res.locals.worker as WorkerRecord;
    const leaseId = text(req.query.leaseId, "lease ID");
    const control = store.getWorkerRunControl(caller.id, req.params.id, leaseId);
    if (!control) throw leaseLost();
    res.json({ protocol: PROTOCOL, cancel: control.cancel, leaseExpiresAt: control.leaseExpiresAt });
  });

  worker.post("/runs/:id/artifacts/:name", (req, res) => {
    const name = oneOf(req.params.name, ARTIFACT_NAMES, "artifact name");
    const body = bodyFields(req.body, ["leaseId", "content"]);
    const caller = res.locals.worker as WorkerRecord;
    const leaseId = text(body.leaseId, "lease ID");
    const content = text(body.content, "artifact content", true);
    if (!orchestrator?.writeArtifact) {
      throw new FactoryHttpError(501, "artifacts_unavailable", "Artifact uploads are not configured on this coordinator.");
    }
    const saved = store.transaction(() => {
      if (!store.touchWorkerLease(caller.id, req.params.id, leaseId, LEASE_SECONDS)) return null;
      return orchestrator.writeArtifact!(req.params.id, name, content);
    });
    if (saved === null) throw leaseLost();
    res.json({
      protocol: PROTOCOL,
      name,
      bytes: Buffer.byteLength(saved, "utf8"),
      cancel: store.listCancelRequests(caller.id).includes(req.params.id)
    });
  });

  worker.post("/runs/:id/progress", asyncRoute<{ id: string }>(async (req, res) => {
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
    if (outcome.movedToBuilding) {
      const updatedRun = store.getRun(req.params.id);
      if (updatedRun) await syncLabelsQuietly(updatedRun.productSlug, updatedRun.cardId, updatedRun.id, "building");
    }
    res.json({ protocol: PROTOCOL, lastSeq: outcome.lastSeq, cancel: store.listCancelRequests(caller.id).includes(req.params.id) });
  }));

  worker.post("/runs/:id/result", asyncRoute<{ id: string }>(async (req, res) => {
    const body = bodyFields(req.body, [
      "resultId", "leaseId", "status", "verdict", "headSha", "baseSha", "error", "approvedPlanSha256", "changed", "branchPushed"
    ]);
    const caller = res.locals.worker as WorkerRecord;
    const status = oneOf(body.status, RESULT_STATUSES, "status");
    const verdict = body.verdict === null || body.verdict === undefined ? null : oneOf(body.verdict, ["PASS", "FAIL"] as const, "verdict");
    const headSha = body.headSha === null || body.headSha === undefined ? null : shaText(body.headSha, "head SHA");
    const baseSha = shaText(body.baseSha, "base SHA");
    const error = body.error === null || body.error === undefined ? null : redactTokens(text(body.error, "error", true)).slice(0, 2_000);
    const approvedPlanSha256 = body.approvedPlanSha256 === null || body.approvedPlanSha256 === undefined
      ? null : text(body.approvedPlanSha256, "approved plan SHA-256");
    const changed = body.changed === undefined ? undefined : strings(body.changed, "changed files");
    if (body.branchPushed !== undefined && typeof body.branchPushed !== "boolean") {
      invalidBody("branchPushed must be a boolean.");
    }
    const branchPushed = body.branchPushed === true;
    const leaseId = text(body.leaseId, "lease ID");
    const resultId = text(body.resultId, "result ID");

    const result = store.transaction(() => {
      store.expireLeases();
      const existing = store.getRun(req.params.id);
      const lease = store.getRunLease(req.params.id);
      const activeForCaller = Boolean(
        existing && isActiveRunStatus(existing.status) && lease?.workerId === caller.id && lease.leaseId === leaseId
      );
      const cancelRequested = activeForCaller && store.listCancelRequests(caller.id).includes(req.params.id);
      const product = existing ? store.getProduct(existing.productSlug) : null;
      const card = existing ? store.getCard(existing.cardId) : null;
      const pushDelegated = Boolean(
        existing && canPublishPr && lease?.publishPr && !existing.dryRun && existing.mode !== "plan" &&
        existing.route.builder.provider !== "demo" &&
        (!product?.manifest.rules.requirePlanApproval || Boolean(lease.approvedPlan))
      );
      const priorCardColumn = card?.column ?? null;
      let computedPlanDigest: string | null = null;
      let recordedStatus: RunStatus = status;
      let recordedError: string | null = error;
      if (existing && activeForCaller && !cancelRequested) {
        if (branchPushed && (!pushDelegated || status === "planned")) {
          throw new FactoryHttpError(409, "unexpected_branch_push", "Branch push was not authorized for this run.");
        }
        if ((status === "planned" || status === "pr_ready") && lease?.planScopeDigest && card && product) {
          if (planScopeDigest(card, product.manifest) !== lease.planScopeDigest) {
            throw new FactoryHttpError(409, "scope_changed", "Card scope changed during the run. Generate a fresh Plan Card.");
          }
        }
        if (status === "pr_ready") {
          if (pushDelegated && !branchPushed) {
            throw new FactoryHttpError(409, "branch_push_required", "A publishPr run requires branchPushed: true before reporting pr_ready.");
          }
          if (verdict !== "PASS") {
            throw new FactoryHttpError(409, "review_required", "A pr_ready result requires VERDICT: PASS.");
          }
          if (!headSha || headSha === baseSha) {
            throw new FactoryHttpError(409, "invalid_result", "A pr_ready result requires a headSha distinct from baseSha.");
          }
          if (!changed || changed.length === 0) {
            throw new FactoryHttpError(409, "changed_required", "A pr_ready result must list the changed files.");
          }
          if (product) {
            const audit = evaluatePaths(changed, product.manifest.rules.protected);
            if (audit.denied.length || audit.planOnly.length) {
              const hit = audit.denied[0] ?? audit.planOnly[0]!;
              throw new FactoryHttpError(409, "protected_path", `Protected path cannot be accepted: ${hit.path} — ${hit.reason}`);
            }
            if (product.manifest.rules.requirePlanApproval && !lease?.approvedPlan) {
              throw new FactoryHttpError(409, "plan_approval_required", "Plan approval is required before reporting pr_ready.");
            }
            if (!lease?.approvedPlan && orchestrator) {
              const planText = orchestrator.readArtifact(req.params.id, "plan");
              if (planText?.trim() && planBlocksWork(planText, product.manifest.rules)) {
                throw new FactoryHttpError(409, "plan_too_large", planScopeBlockReason(product.manifest.rules));
              }
            }
          }
          if (lease?.approvedPlan && card && product) {
            const planRun = store.getRun(lease.approvedPlan.runId);
            const planContent = orchestrator?.readArtifact(lease.approvedPlan.runId, "plan") ?? null;
            const intact = Boolean(
              card.planRunId === lease.approvedPlan.runId &&
              planRun?.planDigest &&
              planContent &&
              planRun.planDigest === planDigest(card, product.manifest, planContent)
            );
            if (!intact) {
              throw new FactoryHttpError(409, "plan_changed", "Plan approval changed during the run. Check the Plan Card again.");
            }
          }
          if (orchestrator?.writeArtifact) {
            const verdictText = orchestrator.readArtifact(req.params.id, "verdict");
            if (!verdictText || parseVerdict(verdictText) !== "PASS") {
              throw new FactoryHttpError(409, "review_required", "Upload a verdict artifact with VERDICT: PASS before reporting pr_ready.");
            }
          }
        }
        if (status === "planned" || (status === "blocked" && existing.mode !== "build")) {
          const planText = orchestrator?.readArtifact(req.params.id, "plan") ?? null;
          if (status === "planned" && orchestrator && !planText?.trim()) {
            throw new FactoryHttpError(409, "plan_required", "Upload a non-empty plan artifact before reporting planned.");
          }
          const scopeIntact = !lease?.planScopeDigest ||
            (Boolean(card && product) && planScopeDigest(card!, product!.manifest) === lease.planScopeDigest);
          if (planText?.trim() && card && product && scopeIntact) {
            computedPlanDigest = planDigest(card, product.manifest, planText);
            if (status === "planned" && planBlocksWork(planText, product.manifest.rules)) {
              recordedStatus = "blocked";
              recordedError = planScopeBlockReason(product.manifest.rules);
            }
          }
        }
      }
      const outcome = store.recordWorkerResult(caller.id, req.params.id, leaseId, resultId, {
        status: recordedStatus, verdict, headSha, baseSha,
        error: recordedError,
        planDigest: computedPlanDigest,
        approvedPlanSha256,
        branchPushed
      });
      const updated = store.getRun(req.params.id);
      const movedToInReview = outcome === "accepted" && updated?.status === "pr_ready" &&
        priorCardColumn !== null && priorCardColumn !== "in_review" && priorCardColumn !== "done";
      const shouldPublishPr = Boolean(
        updated && updated.status === "pr_ready" && updated.branchPushed && pushDelegated && !updated.prUrl &&
        (outcome === "accepted" || outcome === "duplicate")
      );
      return {
        outcome,
        status: updated?.status ?? recordedStatus,
        prUrl: updated?.prUrl ?? null,
        run: updated,
        movedToInReview,
        shouldPublishPr
      };
    });
    if (result.outcome === "stale_result") throw new FactoryHttpError(409, "stale_result", "This result was not accepted and changed nothing.");

    let prUrl = result.prUrl;
    if (result.shouldPublishPr && result.run && github?.createDraftPr) {
      const product = store.getProduct(result.run.productSlug);
      const card = store.getCard(result.run.cardId);
      if (product && card) {
        const preview = orchestrator?.readArtifact(result.run.id, "pr_preview") ?? null;
        const previewSplit = preview?.indexOf("\n---\n") ?? -1;
        const extractedBody = previewSplit >= 0 ? preview!.slice(previewSplit + "\n---\n".length).trim() : "";
        const rawBody = extractedBody || [
          "## Summary",
          card.title,
          "",
          `<!-- factory:card=${card.id} factory:run=${result.run.id} -->`
        ].join("\n");
        const refsPattern = card.issue ? new RegExp(`^Refs #${card.issue.number}(?!\\d)`) : null;
        const bodyText = card.issue && refsPattern && !refsPattern.test(rawBody)
          ? `Refs #${card.issue.number}\n\n${rawBody}`
          : rawBody;
        const title = redactTokens(`${kindPrefix(card.kind)}: ${card.title}`)
          .replace(/[\r\n]+/g, " ")
          .trim()
          .slice(0, 120);
        try {
          const opened = await github.createDraftPr(product.manifest, {
            branch: result.run.branch,
            title,
            body: truncatePrBody(redactTokens(bodyText))
          });
          if (opened.prUrl) {
            prUrl = opened.prUrl;
            const recordedPr = store.transaction(() => {
              const currentRun = store.getRun(result.run!.id);
              if (!currentRun || currentRun.prUrl) return false;
              store.updateRun(result.run!.id, { prUrl });
              const currentCard = store.getCard(card.id);
              const latestRunId = store.listRunsForCard(card.id, 1)[0]?.id;
              if (currentCard && latestRunId === result.run!.id) store.updateCard(card.id, { prUrl });
              return true;
            });
            if (recordedPr) {
              store.appendRunEvent(result.run.id, "log", {
                role: "factory",
                stream: "stdout",
                text: `Draft PR ready: ${prUrl}\n`
              });
            }
          }
        } catch (err) {
          const detail = redactTokens(err instanceof Error ? err.message : String(err)).slice(0, 300);
          store.appendRunEvent(result.run.id, "log", {
            role: "factory",
            stream: "stderr",
            text: `Draft PR creation skipped: ${detail}\n`
          });
        }
      }
    }
    if (result.movedToInReview && result.run) {
      await syncLabelsQuietly(result.run.productSlug, result.run.cardId, result.run.id, "in_review");
    }
    res.json({
      protocol: PROTOCOL,
      recorded: result.outcome === "accepted",
      status: result.status,
      ...(prUrl ? { prUrl } : {})
    });
  }));

  admin.post("/enrolments", (req, res) => {
    bodyFields(req.body, []);
    const enrolmentToken = token();
    const expiresAt = new Date(Date.now() + ENROLMENT_MS).toISOString();
    store.createWorkerEnrolment(hash(enrolmentToken), expiresAt);
    res.status(201).json({ protocol: PROTOCOL, token: enrolmentToken, expiresAt });
  });
  admin.get("/", (_req, res) => {
    store.expireLeases();
    res.json({ workers: store.listWorkerSummaries() });
  });
  admin.post("/:id/revoke", (req, res) => {
    bodyFields(req.body, []);
    if (!store.revokeWorker(req.params.id)) throw new FactoryHttpError(404, "worker_not_found", "Active worker not found.");
    res.status(204).end();
  });
  return { worker, admin };
}
