import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import {
  buildDefaultManifest,
  canonicalVendor,
  type ArtifactName,
  type Card,
  type FactoryManifest,
  type RouteRole,
  type RunStatus
} from "@infinite-arms/shared";
import type { ProviderExecutionResult, ProviderRegistry } from "../contracts.js";
import { planBlocksWork, planScopeBlockReason } from "../orchestrator/plan-scope.js";
import { buildBuilderPrompt, buildPlannerPrompt, buildReviewerPrompt, readAgentsExcerpt } from "../orchestrator/prompts.js";
import { evaluatePaths } from "../orchestrator/protect.js";
import { Halt, kindPrefix } from "../orchestrator/state.js";
import { parseVerdict } from "../orchestrator/verdict.js";
import { runVerification, selectVerifyProfiles } from "../orchestrator/verify.js";
import {
  assertRepoReady,
  changedFiles,
  commitAll,
  committedFiles,
  createWorktree,
  currentBranch,
  describeSnapshotChange,
  diffStat,
  fullDiff,
  git,
  headSha,
  linkDependencies,
  matchesCommit,
  removeWorktree,
  resolveBaseSha,
  snapshotWorktree,
  worktreePathFor
} from "../orchestrator/worktree.js";
import { redactPrivatePaths, sanitizeOutput } from "../redact.js";
import { runCli, scrubEnv } from "../providers/cli.js";
import { WorkerApiError, type WorkerAssignment, type WorkerClient, type WorkerEvent, type WorkerResult } from "./client.js";

const DEFAULT_HEARTBEAT_MS = 25_000;
const DEFAULT_POLL_MS = 2_000;
const DEFAULT_CONTROL_POLL_MS = 5_000;
const DEFAULT_PROGRESS_FLUSH_MS = 250;
const DEFAULT_RESULT_RETRY_DELAY_MS = 250;
const MAX_RETRY_ATTEMPTS = 8;
const MAX_RETRY_DELAY_MS = 5_000;
const MAX_PROGRESS_BATCH = 200;
const MAX_EVENT_CHARS = 8_000;
const MAX_PROGRESS_BYTES = 128_000;
const MAX_ARTIFACT_BYTES = 180_000;
const MAX_PENDING_BATCHES = 50;

const SAFE_RUN_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SAFE_BRANCH = /^factory\/[A-Za-z0-9._-]+$/;
const GUARDRAIL_BLOCK_CODES = new Set([
  "scope_changed",
  "plan_changed",
  "protected_path",
  "plan_approval_required",
  "plan_too_large",
  "unexpected_branch_push",
  "branch_push_required"
]);

type ProgressStatus = Extract<RunStatus, "planning" | "building" | "verifying" | "reviewing">;
type TerminalStatus = Extract<RunStatus, "planned" | "pr_ready" | "failed" | "blocked">;

export interface WorkerProductCheckout {
  slug: string;
  checkout: string;
  name?: string;
  repo?: string;
  baseRef?: string;
}

export interface WorkerRunOutcome {
  runId: string;
  outcome: "completed" | "cancelled" | "lease_lost" | "stale_result" | "aborted";
  status: TerminalStatus | null;
  verdict?: "PASS" | "FAIL" | null;
  headSha?: string | null;
  branchPushed?: boolean;
  error?: string | null;
}

export interface ExecuteAssignmentOptions {
  client: WorkerClient;
  assignment: WorkerAssignment;
  product: WorkerProductCheckout;
  providers: ProviderRegistry;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  worktreeRoot?: string;
  controlPollMs?: number;
  progressFlushMs?: number;
  resultRetryDelayMs?: number;
}

export interface WorkerAgentOptions {
  client: WorkerClient;
  providers: ProviderRegistry;
  products: WorkerProductCheckout[];
  maxConcurrentRuns?: number;
  roles?: RouteRole[];
  env?: NodeJS.ProcessEnv;
  worktreeRoot?: string;
  heartbeatMs?: number;
  pollMs?: number;
  controlPollMs?: number;
  progressFlushMs?: number;
  resultRetryDelayMs?: number;
  onOutcome?: (outcome: WorkerRunOutcome) => void;
  onError?: (error: Error) => void;
}

class LeaseLostError extends Error {
  constructor(message = "Lease lost.") {
    super(message);
    this.name = "LeaseLostError";
  }
}

class CancelledError extends Error {
  constructor(message = "cancelled") {
    super(message);
    this.name = "CancelledError";
  }
}

class ShutdownError extends Error {
  constructor(message = "Worker shutting down.") {
    super(message);
    this.name = "ShutdownError";
  }
}

class TransportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TransportError";
  }
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function truncateUtf8(text: string, maxBytes: number, marker: string): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const markerBytes = Buffer.byteLength(marker, "utf8");
  const budget = Math.max(0, maxBytes - markerBytes);
  const sliced = Buffer.from(text, "utf8").subarray(0, budget).toString("utf8");
  // Drop a potentially split trailing replacement char when slicing multi-byte UTF-8.
  return `${sliced.replace(/\uFFFD$/, "")}${marker}`;
}

function truncateChars(text: string, maxChars: number, marker: string): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - marker.length))}${marker}`;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function isLeaseOrAuthLost(error: unknown): boolean {
  return error instanceof WorkerApiError && (error.leaseLost || error.status === 401);
}

function isRetryableTransportError(error: unknown): boolean {
  return !(error instanceof WorkerApiError) || error.status >= 500;
}

function retryBackoffMs(baseDelayMs: number, attempt: number): number {
  return Math.min(MAX_RETRY_DELAY_MS, baseDelayMs * (2 ** attempt));
}

function isSafeBranch(branch: string): boolean {
  return SAFE_BRANCH.test(branch) && !branch.includes("..") && !branch.endsWith(".") && !branch.endsWith(".lock");
}

/** Build the protocol 1 capabilities payload from local providers and product checkouts. */
export function buildWorkerCapabilities(input: {
  providers: ProviderRegistry;
  products: WorkerProductCheckout[];
  maxConcurrentRuns?: number;
  activeRuns?: number;
  roles?: RouteRole[];
}): Record<string, unknown> {
  const maxConcurrentRuns = Math.max(1, Math.floor(input.maxConcurrentRuns ?? 1));
  return {
    protocol: 1,
    providers: input.providers
      .discover()
      .filter((p) => p.kind === "cli")
      .map((p) => ({ provider: p.id, ready: p.state === "ready" })),
    roles: input.roles ?? ["planner", "builder", "reviewer"],
    products: input.products.map((p) => ({
      slug: p.slug,
      checkoutPresent: existsSync(p.checkout),
      ...(p.baseRef ? { baseRef: p.baseRef } : {})
    })),
    capacity: {
      maxConcurrentRuns,
      activeRuns: Math.max(0, Math.floor(input.activeRuns ?? 0))
    }
  };
}

function manifestFromAssignment(assignment: WorkerAssignment, product: WorkerProductCheckout): FactoryManifest {
  const base = buildDefaultManifest({
    slug: assignment.product.slug,
    name: product.name ?? assignment.product.slug,
    repo: product.repo ?? assignment.product.repo ?? assignment.product.slug,
    checkout: product.checkout,
    defaultBranch: assignment.product.baseRef
  });
  return {
    ...base,
    route: assignment.route,
    rules: {
      ...base.rules,
      protected: assignment.rules.protected,
      denyCommands: assignment.rules.denyCommands,
      ...(assignment.rules.maxPlanSize ? { maxPlanSize: assignment.rules.maxPlanSize } : {})
    },
    verify: assignment.rules.verify
  };
}

function cardFromAssignment(assignment: WorkerAssignment): Card {
  return {
    id: assignment.card.id,
    productSlug: assignment.product.slug,
    boardId: assignment.card.boardId,
    column: "building",
    priority: "none",
    kind: assignment.card.kind,
    title: assignment.card.title,
    body: assignment.card.body,
    paths: assignment.card.paths,
    issue: null,
    route: assignment.route,
    planApproval: assignment.approvedPlan ? "approved" : "none",
    planRunId: assignment.approvedPlan?.runId ?? null,
    prUrl: null,
    labelSync: "not-applicable",
    latestRunStatus: null,
    latestVerdict: null,
    latestError: null,
    createdAt: "",
    updatedAt: ""
  };
}

async function resolvePinnedBase(
  checkout: string,
  baseRef: string,
  pinnedBaseSha: string,
  skipFetch: boolean
): Promise<string> {
  if (!pinnedBaseSha) {
    const resolved = await resolveBaseSha(checkout, baseRef, !skipFetch);
    return resolved.sha;
  }
  const verify = async () => {
    const res = await git(checkout, ["rev-parse", "--verify", "--quiet", `${pinnedBaseSha}^{commit}`]);
    return res.code === 0 ? res.stdout.trim() : "";
  };
  let resolved = await verify();
  if (!resolved && !skipFetch) {
    await git(checkout, ["fetch", "--quiet", "origin", baseRef], { timeoutMs: 30_000 });
    resolved = await verify();
  }
  if (!resolved) throw new Halt("failed", "base_unavailable");
  return resolved;
}

interface QueuedBatch {
  seq: number;
  events: WorkerEvent[];
  status?: ProgressStatus;
}

class RunReporter {
  readonly controller = new AbortController();
  private nextSeq = 0;
  private pendingEvents: WorkerEvent[] = [];
  private pendingBatches: QueuedBatch[] = [];
  private flushChain: Promise<void> = Promise.resolve();
  private flushScheduled = false;
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private controlTimer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;
  private _cancelled = false;
  private _leaseLost = false;
  private _shutdown = false;
  private readonly clean: (text: string) => string;

  constructor(
    private readonly client: WorkerClient,
    private readonly runId: string,
    private readonly leaseId: string,
    clean: (text: string) => string,
    private readonly progressFlushMs: number,
    private readonly controlPollMs: number,
    private readonly retryDelayMs: number
  ) {
    this.clean = clean;
    if (this.controlPollMs > 0) this.scheduleControl();
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get cancelled(): boolean {
    return this._cancelled;
  }

  get leaseLost(): boolean {
    return this._leaseLost;
  }

  get shutdown(): boolean {
    return this._shutdown;
  }

  abortAsCancelled(): void {
    if (this._leaseLost || this._shutdown) return;
    this._cancelled = true;
    if (!this.controller.signal.aborted) this.controller.abort("cancelled");
  }

  abortAsLeaseLost(): void {
    this._leaseLost = true;
    this.pendingEvents = [];
    this.pendingBatches = [];
    if (!this.controller.signal.aborted) this.controller.abort("lease_lost");
  }

  abortAsShutdown(): void {
    if (this._leaseLost) return;
    this._shutdown = true;
    this.pendingEvents = [];
    this.pendingBatches = [];
    if (!this.controller.signal.aborted) this.controller.abort("shutdown");
  }

  checkActive(): void {
    if (this._leaseLost) throw new LeaseLostError();
    if (this._shutdown) throw new ShutdownError();
    if (this._cancelled || this.controller.signal.aborted) throw new CancelledError();
  }

  log(role: RouteRole | "factory", text: string, stream: "stdout" | "stderr" = "stdout"): void {
    if (this._leaseLost || this._cancelled || this._shutdown) return;
    const bounded = truncateChars(this.clean(text), MAX_EVENT_CHARS, "\n…[truncated]");
    this.pendingEvents.push({ role, stream, text: bounded, at: new Date().toISOString() });
    if (this.pendingEvents.length >= 25) {
      if (!this.flushScheduled) {
        this.flushScheduled = true;
        void this.flush().finally(() => {
          this.flushScheduled = false;
        });
      }
    } else if (!this.flushTimer && this.progressFlushMs > 0) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = undefined;
        void this.flush();
      }, this.progressFlushMs);
      this.flushTimer.unref?.();
    }
  }

  async setStatus(status: ProgressStatus): Promise<void> {
    this.checkActive();
    await this.flush(status);
    this.checkActive();
  }

  async flush(status?: ProgressStatus): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    this.flushChain = this.flushChain.then(async () => {
      if (this._leaseLost || this._cancelled || this._shutdown) return;
      this.enqueuePending(status);
      await this.drainBatches();
    });
    await this.flushChain;
  }

  private enqueuePending(status?: ProgressStatus): void {
    const queued = this.pendingEvents.splice(0, this.pendingEvents.length);
    if (queued.length === 0 && !status) return;
    const chunks: WorkerEvent[][] = [];
    let current: WorkerEvent[] = [];
    let currentBytes = 0;
    for (const event of queued) {
      const eventBytes = Buffer.byteLength(JSON.stringify(event), "utf8") + 2;
      if (current.length > 0 && (current.length >= MAX_PROGRESS_BATCH || currentBytes + eventBytes > MAX_PROGRESS_BYTES)) {
        chunks.push(current);
        current = [];
        currentBytes = 0;
      }
      current.push(event);
      currentBytes += eventBytes;
    }
    if (current.length > 0 || chunks.length === 0) chunks.push(current);

    for (let i = 0; i < chunks.length; i += 1) {
      const batchStatus = i === chunks.length - 1 ? status : undefined;
      this.pendingBatches.push({
        seq: ++this.nextSeq,
        events: chunks[i]!,
        ...(batchStatus ? { status: batchStatus } : {})
      });
    }
    // Bound retained backlog if the coordinator is unreachable for an extended period,
    // dropping the oldest log-only batches first so phase status transitions stay intact.
    while (this.pendingBatches.length > MAX_PENDING_BATCHES) {
      const dropIdx = this.pendingBatches.findIndex((b) => !b.status);
      this.pendingBatches.splice(dropIdx >= 0 ? dropIdx : 0, 1);
    }
  }

  private renumberFrom(startSeq: number): void {
    let seq = startSeq;
    for (const batch of this.pendingBatches) {
      batch.seq = ++seq;
    }
    this.nextSeq = seq;
  }

  private async drainBatches(): Promise<void> {
    while (this.pendingBatches.length > 0) {
      if (this._leaseLost || this._cancelled || this._shutdown) return;
      const batch = this.pendingBatches[0]!;
      let sent = false;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          const res = await this.client.progress(this.runId, this.leaseId, batch.seq, batch.events, batch.status);
          this.pendingBatches.shift();
          if (res.lastSeq > this.nextSeq) this.nextSeq = res.lastSeq;
          if (res.cancel) this.abortAsCancelled();
          sent = true;
          break;
        } catch (error) {
          if (isLeaseOrAuthLost(error)) {
            this.abortAsLeaseLost();
            return;
          }
          if (error instanceof WorkerApiError && error.code === "seq_gap" && typeof error.detail.lastSeq === "number") {
            this.renumberFrom(error.detail.lastSeq);
            continue;
          }
          // Transient transport or 5xx error: keep this batch with its fixed seq so the
          // next flush retries it safely (and preserves ordering for any later status change).
          return;
        }
      }
      if (!sent) return;
    }
  }

  async uploadArtifact(name: ArtifactName, content: string): Promise<void> {
    this.checkActive();
    const bounded = truncateUtf8(this.clean(content), MAX_ARTIFACT_BYTES, "\n…[artifact truncated]");
    for (let attempt = 0; attempt < MAX_RETRY_ATTEMPTS; attempt += 1) {
      this.checkActive();
      try {
        const res = await this.client.uploadArtifact(this.runId, this.leaseId, name, bounded);
        if (res.cancel) this.abortAsCancelled();
        break;
      } catch (error) {
        if (isLeaseOrAuthLost(error)) {
          this.abortAsLeaseLost();
          throw new LeaseLostError();
        }
        if (!isRetryableTransportError(error)) throw error;
        if (attempt === MAX_RETRY_ATTEMPTS - 1) {
          throw new TransportError(error instanceof Error ? error.message : String(error));
        }
        await sleep(retryBackoffMs(this.retryDelayMs, attempt), this.signal);
      }
    }
    this.checkActive();
  }

  private scheduleControl(): void {
    if (this.stopped || this._leaseLost || this._cancelled || this._shutdown) return;
    this.controlTimer = setTimeout(() => {
      this.controlTimer = undefined;
      void this.pollControl().finally(() => this.scheduleControl());
    }, this.controlPollMs);
    this.controlTimer.unref?.();
  }

  private async pollControl(): Promise<void> {
    if (this.stopped || this._leaseLost || this._cancelled || this._shutdown) return;
    try {
      const res = await this.client.control(this.runId, this.leaseId);
      if (res.cancel) this.abortAsCancelled();
    } catch (error) {
      if (isLeaseOrAuthLost(error)) this.abortAsLeaseLost();
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    if (this.controlTimer) {
      clearTimeout(this.controlTimer);
      this.controlTimer = undefined;
    }
  }
}

async function submitResult(
  client: WorkerClient,
  runId: string,
  leaseId: string,
  result: WorkerResult,
  retryDelayMs: number,
  shutdownSignal?: AbortSignal
): Promise<{ delivery: "accepted"; status: RunStatus } | { delivery: "lease_lost" | "stale_result" }> {
  for (let attempt = 0; attempt < MAX_RETRY_ATTEMPTS; attempt += 1) {
    try {
      const res = await client.result(runId, leaseId, result);
      return { delivery: "accepted", status: res.status };
    } catch (error) {
      if (isLeaseOrAuthLost(error)) return { delivery: "lease_lost" };
      if (error instanceof WorkerApiError && error.code === "stale_result") return { delivery: "stale_result" };
      if (!isRetryableTransportError(error) || attempt === MAX_RETRY_ATTEMPTS - 1 || shutdownSignal?.aborted) throw error;
      await sleep(retryBackoffMs(retryDelayMs, attempt), shutdownSignal);
    }
  }
  return { delivery: "stale_result" };
}

type PhaseOutcome =
  | { kind: "done"; status: TerminalStatus; error: string | null }
  | { kind: "cancelled" }
  | { kind: "lease_lost" }
  | { kind: "shutdown" }
  | { kind: "unreachable"; error: string };

/**
 * Execute one claimed assignment in an isolated local worktree using local providers,
 * streaming redacted progress and artifacts to the coordinator and reporting one terminal result.
 */
export async function executeAssignment(options: ExecuteAssignmentOptions): Promise<WorkerRunOutcome> {
  const { client, assignment, product, providers, env } = options;
  let worktree = "";
  const home = env?.HOME?.trim() || env?.USERPROFILE?.trim() || homedir();
  const clean = (text: string) => redactPrivatePaths(sanitizeOutput(text, env), {
    worktree: worktree || undefined,
    checkout: product.checkout,
    home
  });
  const retryDelayMs = options.resultRetryDelayMs ?? DEFAULT_RESULT_RETRY_DELAY_MS;
  const skipFetch = env?.FACTORY_SKIP_FETCH === "1";

  const reporter = new RunReporter(
    client,
    assignment.runId,
    assignment.leaseId,
    clean,
    options.progressFlushMs ?? DEFAULT_PROGRESS_FLUSH_MS,
    options.controlPollMs ?? DEFAULT_CONTROL_POLL_MS,
    retryDelayMs
  );
  const onExternalAbort = () => {
    const reason = options.signal?.reason;
    if (reason === "lease_lost") reporter.abortAsLeaseLost();
    else if (reason === "cancelled") reporter.abortAsCancelled();
    else reporter.abortAsShutdown();
  };
  if (options.signal?.aborted) onExternalAbort();
  else options.signal?.addEventListener("abort", onExternalAbort, { once: true });

  const manifest = manifestFromAssignment(assignment, product);
  const card = cardFromAssignment(assignment);
  const boardVerify = assignment.rules.boardVerify ?? [];

  let createdWorktree = false;
  let linked: string[] = [];
  let resolvedBaseSha = "";
  let reportedBaseSha = assignment.product.baseSha;
  let planText = "";
  let head: string | null = null;
  let changed: string[] = [];
  let stat = "";
  let verification = "";
  let verdict: "PASS" | "FAIL" | null = null;
  let branchPushed = false;
  let cleanupWorktree = !assignment.phases.includes("building");

  const formatPrPreview = (publishNote: string): string => {
    const r = assignment.route;
    const isDemo = r.builder.provider === "demo";
    const title = clean(`${kindPrefix(card.kind)}: ${card.title}`).replace(/[\r\n]+/g, " ").trim().slice(0, 120);
    const verificationHeadline = verification.split("\n")[0]?.trim() || "(not run)";
    const summary = (planText.match(/## Plain-English Summary\s*\n+([\s\S]*?)(?:\n\s*\n|$)/)?.[1] ?? card.title).trim();
    const body = [
      "## Summary",
      clean(summary),
      "",
      "## Checks",
      `- Verification: ${clean(verificationHeadline)}`,
      `- Independent critic: **${verdict ?? "not run"}** by ${r.reviewer.provider}${r.reviewer.model ? ` (${r.reviewer.model})` : ""}`,
      "",
      "## Runtime",
      `- Mode: ${isDemo ? "demo (simulated)" : "live"} · auth: ${isDemo ? "demo" : providers.getHealth(r.builder.provider).authMode}`,
      `- Planner: ${r.planner.provider} · Builder: ${r.builder.provider} · Reviewer: ${r.reviewer.provider}`,
      `- Branch: \`${assignment.branch}\` from \`${resolvedBaseSha || reportedBaseSha || "n/a"}\``,
      "",
      "## Changed files",
      ...(changed.length ? changed.map((f) => `- ${f}`) : ["- (none)"]),
      "",
      "## Rollback",
      `Close this draft PR and delete \`${assignment.branch}\`. The factory never merges or deploys; nothing reaches \`${manifest.product.defaultBranch}\` until a human merges.`,
      "",
      `<!-- factory:card=${card.id} factory:run=${assignment.runId} -->`
    ].join("\n");
    return [
      "# PR preview",
      "",
      `**Title:** ${title}`,
      `**Base:** \`${manifest.product.defaultBranch}\` ← **Head:** \`${assignment.branch}\` (draft)`,
      `**Repo:** ${manifest.product.repo}`,
      `**Publish:** ${clean(publishNote)}`,
      "",
      "---",
      "",
      body
    ].join("\n");
  };

  const callProvider = async (
    role: RouteRole,
    prompt: string,
    readOnly: boolean
  ): Promise<ProviderExecutionResult> => {
    reporter.checkActive();
    const slot = assignment.route[role];
    reporter.log(
      "factory",
      `${role} → ${slot.provider}${slot.model ? ` (${slot.model})` : ""}${readOnly ? " · read-only" : " · write"}\n`
    );
    const res = await providers.run({
      role,
      provider: slot.provider,
      model: slot.model,
      cwd: worktree,
      prompt,
      readOnly,
      signal: reporter.signal,
      onLog: (stream, text) => reporter.log(role, text, stream),
      cardTitle: card.title,
      productSlug: card.productSlug
    });
    reporter.checkActive();
    if (slot.provider !== "demo" && res.simulated) {
      throw new Halt("blocked", "A live run cannot accept simulated results.");
    }
    if (res.blockedReason) throw new Halt("blocked", `${role} (${slot.provider}) blocked: ${res.blockedReason}`);
    if (!res.ok) {
      const lines = res.output.split("\n").map((l) => l.trim()).filter(Boolean);
      const first = lines[0] ?? `exit ${res.exitCode}`;
      const detail = lines.slice(1).find((l) => l !== "--- stderr ---");
      const summary = detail && /^Exited with code \d+\.?$/.test(first) ? `${first} ${detail}` : first;
      throw new Halt("failed", `${role} (${slot.provider}) failed: ${summary.slice(0, 300)}`);
    }
    return res;
  };

  const readOnlyPhase = async (role: RouteRole, prompt: string): Promise<ProviderExecutionResult> => {
    const before = await snapshotWorktree(worktree, linked);
    const res = await callProvider(role, prompt, true);
    const after = await snapshotWorktree(worktree, linked);
    if (before !== after) {
      throw new Halt(
        "blocked",
        `Read-only ${role} (${assignment.route[role].provider}) modified the worktree: ${describeSnapshotChange(before, after)}. The run was stopped.`
      );
    }
    return res;
  };

  const runPhases = async (): Promise<PhaseOutcome> => {
    try {
      reporter.checkActive();
      if (!SAFE_RUN_ID.test(assignment.runId)) {
        throw new Halt("blocked", "Assignment runId is invalid.");
      }
      if (!isSafeBranch(assignment.branch)) {
        throw new Halt("blocked", `Assignment branch "${assignment.branch}" is not a valid factory branch.`);
      }
      const shortId = assignment.runId.replace(/^run_/, "").slice(0, 12) || randomUUID().slice(0, 8);
      const baseWorktreesDir = path.resolve(options.worktreeRoot ?? path.join(product.checkout, ".worktrees"));
      worktree = options.worktreeRoot
        ? path.resolve(options.worktreeRoot, `factory-${shortId}`)
        : path.resolve(worktreePathFor(product.checkout, shortId));
      if (!worktree.startsWith(baseWorktreesDir + path.sep)) {
        throw new Halt("blocked", "Resolved worktree path escapes the worktree root.");
      }

      if (assignment.approvedPlan) {
        if (sha256(assignment.approvedPlan.content) !== assignment.approvedPlan.sha256) {
          throw new Halt("blocked", "Approved plan content did not match its SHA-256 hash.");
        }
        planText = assignment.approvedPlan.content;
      }

      if (assignment.phases.includes("building") && assignment.phases.includes("reviewing")) {
        const b = assignment.route.builder.provider;
        const r = assignment.route.reviewer.provider;
        if (b !== "demo" && canonicalVendor(b) === canonicalVendor(r)) {
          throw new Halt(
            "blocked",
            `Builder (${b}) and reviewer (${r}) are the same vendor (${canonicalVendor(b)}). Pick a reviewer from a different vendor for an independent review.`
          );
        }
      }

      await assertRepoReady(product.checkout);
      resolvedBaseSha = await resolvePinnedBase(
        product.checkout,
        assignment.product.baseRef,
        assignment.product.baseSha,
        skipFetch
      );
      if (!reportedBaseSha) reportedBaseSha = resolvedBaseSha;
      reporter.checkActive();

      await createWorktree(product.checkout, worktree, assignment.branch, resolvedBaseSha);
      createdWorktree = true;
      linked = linkDependencies(product.checkout, worktree, manifest.verify.map((v) => v.cwd));
      reporter.log("factory", `Worktree ready at ${worktree} on ${assignment.branch}\n`);

      if (planText) {
        await reporter.uploadArtifact("plan", planText);
      }

      if (assignment.phases.includes("planning")) {
        await reporter.setStatus("planning");
        const prompt = buildPlannerPrompt({
          manifest,
          card,
          agentsExcerpt: readAgentsExcerpt(worktree),
          verifyProfiles: selectVerifyProfiles(manifest, card.paths, boardVerify)
        });
        const res = await readOnlyPhase("planner", prompt);
        planText = clean(res.output);
        if (!planText.trim()) throw new Halt("failed", "Planner returned an empty Plan Card.");
        await reporter.uploadArtifact("plan", planText);
        if (!assignment.phases.includes("building")) {
          await reporter.flush();
          reporter.checkActive();
          return { kind: "done", status: "planned", error: null };
        }
        if (planBlocksWork(planText, manifest.rules)) {
          throw new Halt("blocked", planScopeBlockReason(manifest.rules));
        }
      }

      if (assignment.phases.includes("building")) {
        await reporter.setStatus("building");
        const prompt = buildBuilderPrompt({
          manifest,
          card,
          plan: planText,
          branch: assignment.branch,
          verifyProfiles: selectVerifyProfiles(manifest, card.paths, boardVerify)
        });
        const res = await callProvider("builder", prompt, false);
        const branchNow = await currentBranch(worktree);
        if (branchNow !== assignment.branch) {
          throw new Halt("blocked", `Builder left the factory branch (now on "${branchNow}"). The run was stopped.`);
        }
        if (await headSha(worktree) !== resolvedBaseSha) {
          throw new Halt("blocked", "Builder changed HEAD. Only the factory may commit the reviewed changes.");
        }
        const nextChanged = await changedFiles(worktree, resolvedBaseSha, linked);
        if (nextChanged.length === 0) {
          throw new Halt("failed", "Builder finished without changing any files.");
        }
        const audit = evaluatePaths(nextChanged, manifest.rules.protected);
        if (audit.denied.length || audit.planOnly.length) {
          const hit = audit.denied[0] ?? audit.planOnly[0]!;
          const kind = audit.denied.length ? "a protected path" : "a plan-only path";
          throw new Halt("blocked", `Builder touched ${kind}: ${hit.path} — ${hit.reason} Nothing was committed.`);
        }
        reporter.checkActive();
        await commitAll(
          worktree,
          `${kindPrefix(card.kind)}: ${card.title}\n\nfactory:card=${card.id}\nfactory:run=${assignment.runId}`,
          linked
        );
        const sha = await headSha(worktree);
        const actual = await committedFiles(worktree, resolvedBaseSha);
        if (sha === resolvedBaseSha || !await matchesCommit(worktree, assignment.branch, sha) ||
            JSON.stringify(actual) !== JSON.stringify(nextChanged)) {
          throw new Halt("blocked", "The committed change differs from the files checked before commit.");
        }
        head = sha;
        changed = nextChanged;
        stat = await diffStat(worktree, resolvedBaseSha);
        await reporter.uploadArtifact(
          "diff",
          [
            `# Diff summary — ${card.title}`,
            "",
            `Branch: \`${assignment.branch}\``,
            `Base: \`${resolvedBaseSha}\` → Head: \`${sha}\``,
            "",
            "## Changed files",
            ...changed.map((f) => `- ${f}`),
            "",
            "## Stat",
            "```",
            stat.trim(),
            "```",
            "",
            "## Builder notes",
            clean(res.output).slice(0, 20_000)
          ].join("\n")
        );
      }

      if (assignment.phases.includes("verifying")) {
        await reporter.setStatus("verifying");
        const profiles = selectVerifyProfiles(manifest, changed, boardVerify);
        const res = await runVerification({
          profiles,
          worktree,
          denyCommands: manifest.rules.denyCommands,
          signal: reporter.signal,
          onLog: (stream, text) => reporter.log("factory", text, stream),
          env
        });
        verification = clean(res.text);
        await reporter.uploadArtifact("verification", verification);
        reporter.checkActive();
        if (!res.ok) {
          const denied = res.steps.some((s) => s.status === "denied");
          throw new Halt(denied ? "blocked" : "failed", res.failure ?? "Verification failed.");
        }
      }

      if (assignment.phases.includes("reviewing")) {
        await reporter.setStatus("reviewing");
        if (!head || !await matchesCommit(worktree, assignment.branch, head)) {
          throw new Halt("blocked", "Verification changed the branch, commit or tracked files. Review was skipped.");
        }
        const diff = await fullDiff(worktree, resolvedBaseSha);
        const prompt = buildReviewerPrompt({
          manifest,
          card,
          plan: planText,
          diffStat: stat,
          diff,
          verification
        });
        const res = await readOnlyPhase("reviewer", prompt);
        const reviewerOutput = clean(res.output);
        verdict = parseVerdict(reviewerOutput);
        const slot = assignment.route.reviewer;
        await reporter.uploadArtifact(
          "verdict",
          [
            `# Critic verdict: ${verdict}`,
            "",
            `Reviewer: ${slot.provider}${slot.model ? ` (${slot.model})` : ""} · auth: ${res.authMode}`,
            `Builder: ${assignment.route.builder.provider} · vendor check: ${canonicalVendor(assignment.route.builder.provider)} ≠ ${canonicalVendor(slot.provider)}`,
            "",
            "---",
            "",
            reviewerOutput
          ].join("\n")
        );
      }

      if (verdict !== "PASS") {
        await reporter.uploadArtifact("pr_preview", formatPrPreview("Not published: the critic did not pass the change."));
        await reporter.flush();
        reporter.checkActive();
        return { kind: "done", status: "failed", error: "Independent reviewer returned VERDICT: FAIL. See verdict.md." };
      }

      const wantsPush = assignment.publishPr === true && !assignment.dryRun && assignment.route.builder.provider !== "demo";
      let publishNote: string;
      if (wantsPush) {
        reporter.checkActive();
        if (!head || !await matchesCommit(worktree, assignment.branch, head)) {
          throw new Halt("blocked", "The reviewed branch changed before publication.");
        }
        const pubEnv = scrubEnv(env ?? process.env, [
          "SSH_AUTH_SOCK",
          "GIT_SSH_COMMAND",
          "GH_TOKEN",
          "GITHUB_TOKEN",
          "GH_HOST",
          "GH_CONFIG_DIR",
          "XDG_CONFIG_HOME"
        ], {
          GIT_TERMINAL_PROMPT: "0",
          GH_PROMPT_DISABLED: "1"
        });
        reporter.log("factory", `Pushing ${assignment.branch} to origin…\n`);
        const push = await runCli({
          bin: "git",
          args: ["push", "origin", `${head}:refs/heads/${assignment.branch}`],
          cwd: worktree,
          env: pubEnv,
          signal: reporter.signal,
          timeoutMs: 120_000
        });
        reporter.checkActive();
        if (push.exitCode !== 0 || push.timedOut) {
          const lastLine = (push.stderr || push.stdout).trim().split("\n").pop()?.trim();
          const detail = clean(lastLine || (push.timedOut ? "timed out" : push.spawnError || `exit ${push.exitCode}`));
          publishNote = `Push failed: ${detail}`;
          await reporter.uploadArtifact("pr_preview", formatPrPreview(publishNote));
          await reporter.flush();
          reporter.checkActive();
          return { kind: "done", status: "failed", error: publishNote };
        }
        branchPushed = true;
        publishNote = `Branch pushed to origin: ${assignment.branch}`;
      } else {
        publishNote = !assignment.publishPr
          ? "Not published: publishPr was not requested."
          : assignment.dryRun
            ? "Not published: dry run (pass dryRun: false with publishPr: true)."
            : "Not published: demo runs never push.";
      }

      await reporter.uploadArtifact("pr_preview", formatPrPreview(publishNote));
      await reporter.flush();
      reporter.checkActive();
      return { kind: "done", status: "pr_ready", error: null };
    } catch (error) {
      if (reporter.leaseLost || error instanceof LeaseLostError) return { kind: "lease_lost" };
      if (reporter.shutdown || error instanceof ShutdownError) return { kind: "shutdown" };
      if (reporter.cancelled || error instanceof CancelledError) return { kind: "cancelled" };
      if (error instanceof TransportError) return { kind: "unreachable", error: error.message };
      await reporter.flush().catch(() => undefined);
      if (reporter.leaseLost) return { kind: "lease_lost" };
      if (reporter.shutdown) return { kind: "shutdown" };
      if (reporter.cancelled) return { kind: "cancelled" };
      if (error instanceof Halt) return { kind: "done", status: error.status, error: error.message };
      const message = error instanceof Error ? error.message : String(error);
      return { kind: "done", status: "failed", error: `Worker error: ${message}` };
    }
  };

  const reportOnce = async (
    status: TerminalStatus,
    error: string | null,
    branchPushedOverride?: boolean
  ): Promise<WorkerRunOutcome> => {
    const baseForResult = reportedBaseSha || resolvedBaseSha || "unknown";
    const reportedBranchPushed = branchPushedOverride ?? branchPushed;
    const payload: WorkerResult = {
      resultId: randomUUID(),
      status,
      verdict,
      headSha: head,
      baseSha: baseForResult,
      error: error ? clean(error) : null,
      approvedPlanSha256: assignment.approvedPlan?.sha256 ?? null,
      ...(changed.length > 0 ? { changed } : {}),
      branchPushed: reportedBranchPushed
    };
    const shutdownSignal = options.signal?.reason === "shutdown" || !options.signal?.aborted
      ? options.signal
      : undefined;
    const res = await submitResult(client, assignment.runId, assignment.leaseId, payload, retryDelayMs, shutdownSignal);
    if (res.delivery !== "accepted") {
      cleanupWorktree = true;
      if (res.delivery === "lease_lost") {
        return { runId: assignment.runId, outcome: "lease_lost", status: null };
      }
      // If cancellation raced between our final flush and result submission, acknowledge it now.
      if (error !== "cancelled") {
        const ctl = await client.control(assignment.runId, assignment.leaseId).catch(() => null);
        if (ctl?.cancel) {
          return await reportOnce("failed", "cancelled").catch(
            (): WorkerRunOutcome => ({ runId: assignment.runId, outcome: "stale_result", status: null, error: "cancelled" })
          );
        }
      }
      return { runId: assignment.runId, outcome: "stale_result", status: null, error: payload.error };
    }
    const recordedStatus: TerminalStatus =
      res.status === "planned" || res.status === "pr_ready" || res.status === "failed" || res.status === "blocked"
        ? res.status
        : status;
    const outcome: WorkerRunOutcome["outcome"] = error === "cancelled" ? "cancelled" : "completed";
    if (outcome === "cancelled" || recordedStatus === "planned") cleanupWorktree = true;
    return {
      runId: assignment.runId,
      outcome,
      status: recordedStatus,
      verdict,
      headSha: head,
      branchPushed,
      error: payload.error
    };
  };

  try {
    const phaseOutcome = await runPhases();
    if (phaseOutcome.kind === "lease_lost") {
      cleanupWorktree = true;
      return { runId: assignment.runId, outcome: "lease_lost", status: null };
    }
    if (phaseOutcome.kind === "shutdown") {
      cleanupWorktree = true;
      return { runId: assignment.runId, outcome: "aborted", status: null };
    }
    if (phaseOutcome.kind === "unreachable") {
      // Do not actively fail a leased run when the coordinator was temporarily unreachable;
      // discard the local worktree and let the coordinator expire the lease cleanly.
      cleanupWorktree = true;
      return { runId: assignment.runId, outcome: "stale_result", status: null, error: clean(phaseOutcome.error) };
    }
    if (phaseOutcome.kind === "cancelled") {
      cleanupWorktree = true;
      try {
        return await reportOnce("failed", "cancelled");
      } catch (reportError) {
        if (isLeaseOrAuthLost(reportError)) {
          return { runId: assignment.runId, outcome: "lease_lost", status: null };
        }
        const msg = reportError instanceof Error ? reportError.message : String(reportError);
        return { runId: assignment.runId, outcome: "stale_result", status: null, error: clean(msg) };
      }
    }

    // Separate final result submission from phase execution: a transport failure while reporting
    // `pr_ready` or `planned` must never send a second `failed` result with a new resultId.
    try {
      return await reportOnce(phaseOutcome.status, phaseOutcome.error);
    } catch (reportError) {
      if (isLeaseOrAuthLost(reportError)) {
        cleanupWorktree = true;
        return { runId: assignment.runId, outcome: "lease_lost", status: null };
      }
      if (reportError instanceof WorkerApiError && GUARDRAIL_BLOCK_CODES.has(reportError.code)) {
        try {
          const overridePush = reportError.code === "unexpected_branch_push" ? false : undefined;
          return await reportOnce("blocked", reportError.message, overridePush);
        } catch {
          cleanupWorktree = true;
          return { runId: assignment.runId, outcome: "stale_result", status: null, error: clean(reportError.message) };
        }
      }
      const msg = reportError instanceof Error ? reportError.message : String(reportError);
      cleanupWorktree = true;
      return { runId: assignment.runId, outcome: "stale_result", status: null, error: clean(msg) };
    }
  } finally {
    reporter.stop();
    options.signal?.removeEventListener("abort", onExternalAbort);
    if (createdWorktree && cleanupWorktree) {
      await removeWorktree(product.checkout, worktree, assignment.branch).catch(() => undefined);
    }
  }
}

/**
 * Long-lived worker agent that heartbeats capabilities, pulls and executes runs in local
 * worktrees up to `maxConcurrentRuns`, and stops cleanly on revocation or shutdown.
 */
export function createWorkerAgent(options: WorkerAgentOptions) {
  const maxConcurrentRuns = Math.max(1, Math.floor(options.maxConcurrentRuns ?? 1));
  const productsBySlug = new Map(options.products.map((p) => [p.slug, p]));
  const active = new Map<string, AbortController>();

  const capabilities = () => buildWorkerCapabilities({
    providers: options.providers,
    products: options.products,
    maxConcurrentRuns,
    activeRuns: active.size,
    roles: options.roles
  });

  const abortAll = (reason: "cancelled" | "lease_lost" | "shutdown") => {
    for (const controller of active.values()) {
      if (!controller.signal.aborted) controller.abort(reason);
    }
  };

  async function heartbeat(): Promise<{ ok: boolean; revoked: boolean; cancelRunIds: string[] }> {
    try {
      const res = await options.client.heartbeat(capabilities(), [...active.keys()]);
      for (const runId of res.cancelRunIds) {
        const controller = active.get(runId);
        if (controller && !controller.signal.aborted) controller.abort("cancelled");
      }
      return { ok: true, revoked: false, cancelRunIds: res.cancelRunIds };
    } catch (error) {
      if (error instanceof WorkerApiError && error.status === 401) {
        abortAll("lease_lost");
        return { ok: false, revoked: true, cancelRunIds: [] };
      }
      options.onError?.(error instanceof Error ? error : new Error(String(error)));
      return { ok: false, revoked: false, cancelRunIds: [] };
    }
  }

  async function runAssignment(assignment: WorkerAssignment, signal?: AbortSignal): Promise<WorkerRunOutcome> {
    const product = productsBySlug.get(assignment.product.slug);
    if (!product) {
      const baseSha = assignment.product.baseSha || "unknown";
      const missingError = `Product "${assignment.product.slug}" is not configured on this worker.`;
      let outcome: WorkerRunOutcome;
      try {
        const res = await submitResult(
          options.client,
          assignment.runId,
          assignment.leaseId,
          {
            resultId: randomUUID(),
            status: "failed",
            verdict: null,
            headSha: null,
            baseSha,
            error: missingError
          },
          options.resultRetryDelayMs ?? DEFAULT_RESULT_RETRY_DELAY_MS
        );
        outcome = res.delivery === "accepted"
          ? { runId: assignment.runId, outcome: "completed", status: "failed", error: missingError }
          : { runId: assignment.runId, outcome: res.delivery, status: null };
      } catch (error) {
        outcome = isLeaseOrAuthLost(error)
          ? { runId: assignment.runId, outcome: "lease_lost", status: null }
          : { runId: assignment.runId, outcome: "stale_result", status: null, error: missingError };
      }
      options.onOutcome?.(outcome);
      return outcome;
    }

    const controller = new AbortController();
    const onParentAbort = () => {
      if (!controller.signal.aborted) controller.abort(signal?.reason ?? "shutdown");
    };
    if (signal?.aborted) onParentAbort();
    else signal?.addEventListener("abort", onParentAbort, { once: true });

    active.set(assignment.runId, controller);
    try {
      const outcome = await executeAssignment({
        client: options.client,
        assignment,
        product,
        providers: options.providers,
        env: options.env,
        signal: controller.signal,
        worktreeRoot: options.worktreeRoot,
        controlPollMs: options.controlPollMs,
        progressFlushMs: options.progressFlushMs,
        resultRetryDelayMs: options.resultRetryDelayMs
      });
      options.onOutcome?.(outcome);
      return outcome;
    } finally {
      active.delete(assignment.runId);
      signal?.removeEventListener("abort", onParentAbort);
    }
  }

  async function claimAndRunOne(signal?: AbortSignal): Promise<WorkerRunOutcome | null> {
    if (signal?.aborted || active.size >= maxConcurrentRuns) return null;
    const assignment = await options.client.claim(signal);
    if (!assignment) return null;
    if (signal?.aborted) {
      return { runId: assignment.runId, outcome: "aborted", status: null };
    }
    return runAssignment(assignment, signal);
  }

  function start(externalSignal?: AbortSignal): { stop: () => Promise<void>; done: Promise<void> } {
    const loopController = new AbortController();
    const inFlight = new Set<Promise<void>>();
    let stopped = false;
    let wakeWaiter: (() => void) | null = null;
    const wake = () => {
      const fn = wakeWaiter;
      wakeWaiter = null;
      fn?.();
    };
    const waitUntilWakeOr = (ms: number): Promise<void> => {
      if (ms <= 0 || stopped || loopController.signal.aborted) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          loopController.signal.removeEventListener("abort", finish);
          if (wakeWaiter === finish) wakeWaiter = null;
          resolve();
        };
        const timer = setTimeout(finish, ms);
        loopController.signal.addEventListener("abort", finish, { once: true });
        wakeWaiter = finish;
      });
    };

    const onExternalAbort = () => {
      stopped = true;
      if (!loopController.signal.aborted) loopController.abort("shutdown");
      abortAll("shutdown");
      wake();
    };
    if (externalSignal?.aborted) onExternalAbort();
    else externalSignal?.addEventListener("abort", onExternalAbort, { once: true });

    const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
    const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
    let hbTimer: ReturnType<typeof setTimeout> | undefined;
    const scheduleHeartbeat = () => {
      if (stopped || loopController.signal.aborted || heartbeatMs <= 0) return;
      hbTimer = setTimeout(() => {
        hbTimer = undefined;
        void heartbeat()
          .then((res) => {
            if (res.revoked) {
              stopped = true;
              if (!loopController.signal.aborted) loopController.abort("lease_lost");
              wake();
            }
          })
          .finally(() => scheduleHeartbeat());
      }, heartbeatMs);
      hbTimer.unref?.();
    };

    const done = (async () => {
      try {
        const first = await heartbeat();
        if (first.revoked) {
          stopped = true;
          return;
        }
        scheduleHeartbeat();

        while (!stopped && !loopController.signal.aborted) {
          let claimedAny = false;
          while (!stopped && !loopController.signal.aborted && active.size < maxConcurrentRuns && inFlight.size < maxConcurrentRuns) {
            let assignment: WorkerAssignment | null = null;
            try {
              assignment = await options.client.claim(loopController.signal);
            } catch (error) {
              if (stopped || loopController.signal.aborted) break;
              if (error instanceof WorkerApiError && error.status === 401) {
                stopped = true;
                abortAll("lease_lost");
                break;
              }
              options.onError?.(error instanceof Error ? error : new Error(String(error)));
              break;
            }
            if (!assignment) break;
            if (stopped || loopController.signal.aborted) break;
            claimedAny = true;
            const task = runAssignment(assignment, loopController.signal)
              .then(() => undefined)
              .catch((error) => options.onError?.(error instanceof Error ? error : new Error(String(error))))
              .finally(() => {
                inFlight.delete(task);
                wake();
              });
            inFlight.add(task);
          }
          if (stopped || loopController.signal.aborted) break;
          if (!claimedAny || active.size >= maxConcurrentRuns || inFlight.size >= maxConcurrentRuns) {
            await waitUntilWakeOr(pollMs);
          }
        }
      } finally {
        if (hbTimer) clearTimeout(hbTimer);
        externalSignal?.removeEventListener("abort", onExternalAbort);
        await Promise.allSettled([...inFlight]);
      }
    })();

    const stop = async () => {
      stopped = true;
      if (!loopController.signal.aborted) loopController.abort("shutdown");
      abortAll("shutdown");
      wake();
      await done;
    };

    return { stop, done };
  }

  return {
    capabilities,
    heartbeat,
    claimAndRunOne,
    start,
    get activeRunIds() {
      return [...active.keys()];
    }
  };
}
