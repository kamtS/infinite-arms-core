import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalVendor, extractPlanPaths, parsePlanSize, planInputsChanged, suggestBundles, type Card, type ColumnId, type RouteRole, type Run, type RunStatus } from "@infinite-arms/shared";
import type { FactoryStore, GithubGateway, Orchestrator, ProviderRegistry, RunEventRecord, StartRunOptions } from "../contracts.js";
import { sanitizeOutput } from "../providers/cli.js";
import { createArtifacts, planDigest, planScopeDigest } from "./artifacts.js";
import { createDelivery } from "./delivery.js";
import { createPhases } from "./phases.js";
import { planBlocksWork, planScopeBlockReason } from "./plan-scope.js";
import { checkPrLimit, checkRoutes, needsSignoff, openRemotePrs, resolveCheckout } from "./preflight.js";
import { evaluatePaths } from "./protect.js";
import { reserveRun } from "./reservation.js";
import { checkCancelled, Halt, OrchestratorError, type RunState } from "./state.js";
import { createWorktree, linkDependencies, removeWorktree } from "./worktree.js";

export { ARTIFACT_FILES } from "./artifacts.js";
export { OrchestratorError };

/** `<repo>/data/runs`, resolved from this file so it works from src (tsx) and dist alike. */
const DEFAULT_RUNS_DIR = fileURLToPath(new URL("../../../data/runs", import.meta.url));

export interface OrchestratorDeps {
  store: FactoryStore;
  github: GithubGateway;
  providers: ProviderRegistry;
  runsDir?: string;
  mode?: "demo" | "live";
  /** Environment for verification and draft PR publication. Defaults to process.env. */
  env?: NodeJS.ProcessEnv;
}

export interface FactoryOrchestrator extends Orchestrator {
  /** Resolves with the final run once it leaves an active status. */
  waitForRun(runId: string): Promise<Run | null>;
  cancelAllActiveRuns(): void;
  /** Waits for active runs to settle (used on shutdown after cancelAllActiveRuns). */
  drainActiveRuns(timeoutMs?: number): Promise<void>;
  readonly runsDir: string;
}

function nowIso(): string {
  return new Date().toISOString();
}

export function createOrchestrator(deps: OrchestratorDeps): FactoryOrchestrator {
  const { store, github, providers } = deps;
  const env = deps.env ?? process.env;
  const orchestratorMode: "demo" | "live" = deps.mode ?? github.mode;
  const runsDir = path.resolve(deps.runsDir ?? env.FACTORY_RUNS_DIR ?? DEFAULT_RUNS_DIR);
  const staleAfterMs = Number(env.FACTORY_STALE_RUN_MS) > 0 ? Number(env.FACTORY_STALE_RUN_MS) : 60 * 60_000;

  const listeners = new Map<string, Set<(ev: RunEventRecord) => void>>();
  const active = new Map<string, { controller: AbortController; done: Promise<void> }>();

  // ---------- events ----------
  const emit = (runId: string, event: RunEventRecord["event"], data: Record<string, unknown>): void => {
    const rec = store.appendRunEvent(runId, event, data);
    for (const listener of listeners.get(runId) ?? []) {
      try {
        listener(rec);
      } catch {
        /* a broken subscriber must not break the run */
      }
    }
  };

  const log = (runId: string, role: RouteRole | "factory", text: string, stream: "stdout" | "stderr" = "stdout") => {
    emit(runId, "log", { role, stream, text: sanitizeOutput(text) });
  };

  const setStatus = (state: RunState, status: RunStatus, message: string) => {
    store.transaction(() => {
      requireCurrentRun(state);
      state.run = store.updateRun(state.run.id, { status })!;
      store.updateCard(state.card.id, { latestRunStatus: status });
    });
    emit(state.run.id, "phase", { status, message });
  };

  const moveCard = async (state: RunState, column: ColumnId) => {
    const card = requireCurrentRun(state);
    if (card.column === column) return;
    const updated = store.updateCard(card.id, { column });
    if (!updated) return;
    store.recordActivity({
      productSlug: card.productSlug,
      cardId: card.id,
      cardTitle: card.title,
      kind: "column_change",
      summary: `Moved to ${column} by factory run ${state.run.id}`,
      fromColumn: card.column,
      toColumn: column
    });
    try {
      const labelSync = await github.syncCardLabels(state.manifest, updated);
      store.updateCard(card.id, { labelSync });
    } catch (err) {
      log(state.run.id, "factory", `Label sync skipped: ${(err as Error).message}\n`, "stderr");
    }
  };

  const demo = orchestratorMode === "demo";
  const artifacts = createArtifacts(runsDir, store, demo, emit);
  const services = { store, env, providers, log, moveCard, setStatus };
  const { planPhase, buildPhase, verifyPhase, reviewPhase } = createPhases(services, artifacts.writeArtifact);
  const deliver = createDelivery(services, artifacts.writeArtifact);

  function requireCurrentRun(state: RunState): Card {
    checkCancelled(state);
    const current = store.getCard(state.card.id);
    if (!current || store.getActiveRunForCard(state.card.id)?.id !== state.run.id) {
      throw new Halt("failed", "This run is no longer active.");
    }
    if (current.issue?.state === "closed" && state.card.issue?.state === "open") {
      throw new Halt("blocked", "The linked issue closed while the run was active.");
    }
    if (planInputsChanged(state.card, current) || state.card.bundleCardId !== current.bundleCardId) {
      throw new Halt("blocked", "Card scope changed during the run. Generate a fresh Plan Card.");
    }
    return current;
  }

  /** The accepted carry-along card ships in the same PR, so it follows the main card into review. */
  function followBundledCard(id: string | null | undefined, productSlug: string, runId: string, prUrl?: string | null): Card | null {
    if (!prUrl) return null;
    const bundled = id ? store.getCard(id) : null;
    if (!bundled || bundled.productSlug !== productSlug || !["intake", "ready"].includes(bundled.column) ||
        store.getActiveRunForCard(bundled.id)) return null;
    const moved = store.updateCard(bundled.id, { column: "in_review", prUrl }) ?? null;
    store.recordActivity({
      productSlug, cardId: bundled.id, cardTitle: bundled.title, kind: "column_change",
      summary: `Moved to in_review: bundled into factory run ${runId}`,
      fromColumn: bundled.column, toColumn: "in_review"
    });
    return moved;
  }

  async function syncBundledLabels(state: RunState, bundled: Card): Promise<void> {
    try {
      const labelSync = await github.syncCardLabels(state.manifest, bundled);
      if (store.getCard(bundled.id)?.column === bundled.column) store.updateCard(bundled.id, { labelSync });
    } catch (err) {
      log(state.run.id, "factory", `Bundled card label sync skipped: ${(err as Error).message}\n`, "stderr");
    }
  }

  function finish(state: RunState, status: "planned" | "blocked" | "failed" | "pr_ready", reason?: string): void {
    const error = reason ? sanitizeOutput(reason) : null;
    const { card, run, verdict, prUrl } = state;
    let bundledMoved: Card | null = null;
    const finished = store.transaction(() => {
      // Recovery in another process may already have finalised a silent run.
      if (store.getActiveRunForCard(card.id)?.id !== run.id) return false;
      if (status === "planned" || status === "pr_ready") requireCurrentRun(state);
      state.run = store.updateRun(run.id, {
        status, error, finishedAt: nowIso(), verdict, prUrl,
        // A plan blocked as too large keeps its digest so a person can still grant a size exception for that exact revision.
        ...(status === "planned" || (status === "blocked" && run.mode !== "build" && state.plan)
          ? { planDigest: planDigest(card, state.manifest, state.plan) } : {})
      })!;
      store.updateCard(card.id, {
        latestRunStatus: status, latestError: error, latestVerdict: verdict,
        ...(status === "planned" ? { planApproval: "pending", planRunId: run.id, bundleCardId: null, sizeException: null } : {}),
        ...(status === "pr_ready" ? { planApproval: "none", planRunId: null } : {}),
        ...(status === "blocked" && run.mode === "plan" ? { sizeException: null } : {}),
        ...(prUrl ? { prUrl } : {})
      });
      if (status === "pr_ready") bundledMoved = followBundledCard(card.bundleCardId, card.productSlug, run.id, prUrl);
      store.recordActivity({
        productSlug: card.productSlug, cardId: card.id, cardTitle: card.title, kind: "run_finished",
        summary: error ? `${run.mode} run ${status}: ${error}` : `${run.mode} run ${status}`,
        runStatus: status, verdict, prUrl
      });
      return true;
    });
    if (!finished) return;
    if (bundledMoved) void syncBundledLabels(state, bundledMoved);
    if (status === "planned" || status === "pr_ready" || status === "blocked") {
      const message = status === "planned" ? "Plan Card ready for approval."
        : status === "blocked" ? error : prUrl ? `Draft PR ready: ${prUrl}` : "PR preview ready.";
      emit(run.id, "phase", { status, message });
    }
    emit(run.id, "done", { status, verdict, error, prUrl });
  }

  function fail(state: RunState, error: unknown): void {
    if (state.controller.signal.aborted) finish(state, "failed", "Cancelled.");
    else if (error instanceof Halt) finish(state, error.status, error.message);
    else finish(state, "failed", `Factory error: ${error instanceof Error ? error.message : String(error)}`);
  }

  async function prepare(state: RunState): Promise<number> {
    const { card, run, manifest } = state;
    mkdirSync(state.runDir, { recursive: true });
    if (run.mode !== "plan" && card.planApproval === "approved" && (run.mode === "build" || !demo)) {
      state.plan = artifacts.currentPlan(card) ?? "";
      if (!state.plan && manifest.rules.requirePlanApproval) {
        store.updateCard(card.id, { planApproval: "none", planRunId: null });
        throw new Halt("blocked", "The approved Plan Card is missing or changed. Generate and approve a fresh plan.");
      }
    }
    checkRoutes(state, providers);
    let remote = 0;
    if (!needsSignoff(state)) {
      remote = await openRemotePrs(state, github);
      checkPrLimit(state, store.countOpenPrCards(card.productSlug), remote);
    }
    if (!demo) {
      const baseSha = await resolveCheckout(state, env);
      state.run = store.updateRun(run.id, { baseSha })!;
    }
    requireCurrentRun(state);
    return remote;
  }

  function beginBuild(state: RunState, remote: number): void {
    store.transaction(() => {
      const current = requireCurrentRun(state);
      checkPrLimit(state, store.countOpenPrCards(current.productSlug), remote, store.countActiveBuilds(current.productSlug));
      if (state.manifest.rules.requirePlanApproval && (!demo || state.run.mode === "build")) {
        if (current.planApproval !== "approved" || current.planRunId !== state.card.planRunId ||
            artifacts.currentPlan(current) !== state.plan) {
          throw new Halt("blocked", "Plan approval changed before the build. Check the Plan Card again.");
        }
      }
      if (current.bundleCardId) {
        const bundled = store.getCard(current.bundleCardId);
        const bundledPlan = bundled && artifacts.currentPlan(bundled);
        if (!bundled || bundled.productSlug !== current.productSlug ||
            !["intake", "ready"].includes(bundled.column) || store.getActiveRunForCard(bundled.id) || !bundledPlan ||
            !suggestBundles([...current.paths, ...extractPlanPaths(state.plan)], parsePlanSize(state.plan), [{
              id: bundled.id, title: bundled.title,
              paths: [...bundled.paths, ...extractPlanPaths(bundledPlan)], size: parsePlanSize(bundledPlan)
            }], { maxPlanSize: state.manifest.rules.maxPlanSize }).length) {
          throw new Halt("blocked", "The accepted bundled card changed. Review the bundle before building.");
        }
        state.bundledCards = [{ title: bundled.title, body: bundled.body }];
      }
      // Spend approval before invoking a writer. A crash or failure leaves the
      // original plan available for an explicit retry, unless its scope changed.
      if (current.planApproval === "approved") store.updateCard(current.id, { planApproval: "pending" });
      setStatus(state, "building", "Builder is implementing the approved plan.");
    });
  }

  async function execute(state: RunState, remote: number): Promise<void> {
    const { run, manifest } = state;
    let createdWorktree = false;
    try {
      state.run = store.updateRun(run.id, { startedAt: nowIso() })!;
      emit(run.id, "phase", { status: "queued", message: `${run.mode} run started (${orchestratorMode}).` });
      if (!demo) {
        await createWorktree(manifest.product.checkout, run.worktree, run.branch, run.baseSha);
        createdWorktree = true;
        state.linked = linkDependencies(manifest.product.checkout, run.worktree, manifest.verify.map(v => v.cwd));
        log(run.id, "factory", `Worktree ready at ${run.worktree} on ${run.branch}\n`);
      }
      // A size exception covers only a saved plan revision, never one generated by this run.
      const reusedPlan = Boolean(state.plan);
      if (state.plan) {
        artifacts.writeArtifact(state, "plan", state.plan);
      } else {
        await planPhase(state);
      }
      if (state.plan && planBlocksWork(state.plan, state.manifest.rules, reusedPlan ? state.card : undefined)) {
        throw new Halt("blocked", planScopeBlockReason(state.manifest.rules));
      }
      if (needsSignoff(state)) {
        finish(state, "planned");
        return;
      }

      beginBuild(state, remote);
      await moveCard(state, "building");
      requireCurrentRun(state);
      await buildPhase(state);
      await verifyPhase(state);
      await reviewPhase(state);
      requireCurrentRun(state);
      await deliver(state);
      if (state.verdict !== "PASS") {
        finish(state, "failed", "Independent reviewer returned VERDICT: FAIL. See verdict.md.");
      } else if (state.publishPr && !run.dryRun && !demo && !state.prUrl) {
        finish(state, "failed", state.publishNote ?? "Draft PR not created.");
      } else {
        await moveCard(state, "in_review");
        finish(state, "pr_ready");
      }
    } catch (error) {
      fail(state, error);
    } finally {
      if (createdWorktree && state.run.status === "planned") {
        await removeWorktree(manifest.product.checkout, run.worktree, run.branch).catch(() => undefined);
      }
    }
  }

  async function startRun(cardId: string, options: StartRunOptions = {}): Promise<Run> {
    const state = reserveRun({
      store, demo, staleAfterMs, runDirFor: artifacts.runDirFor, isLocal: id => active.has(id)
    }, cardId, options);
    const id = state.run.id;
    if (options.remote) {
      const blockRemote = (reason: string) => {
        finish(state, "blocked", reason);
        return store.getRun(id) ?? state.run;
      };
      const { card, manifest, run } = state;
      const { rules } = manifest;
      const paths = evaluatePaths(card.paths, rules.protected);
      const hit = paths.denied[0];
      if (hit) return blockRemote(`Protected path is off limits: ${hit.path} — ${hit.reason}`);
      if (paths.planOnly.length && run.mode !== "plan") {
        return blockRemote(`Protected path requires human approval (plan-only): ${paths.planOnly[0]!.reason}`);
      }
      if (run.mode !== "plan" && card.bundleCardId) {
        return blockRemote("Bundled cards are not yet supported on remote workers. Clear the bundle or run locally.");
      }
      const b = card.route.builder.provider;
      const r = card.route.reviewer.provider;
      if (run.mode !== "plan" && b !== "demo" && canonicalVendor(b) === canonicalVendor(r)) {
        return blockRemote(`Builder (${b}) and reviewer (${r}) are the same vendor (${canonicalVendor(b)}). Pick a reviewer from a different vendor for an independent review.`);
      }
      if (!demo) {
        const required: RouteRole[] = run.mode === "plan" ? ["planner"]
          : run.mode === "build" ? ["builder", "reviewer"] : ["planner", "builder", "reviewer"];
        for (const role of required) {
          if (run.route[role].provider === "demo") {
            return blockRemote("A live run cannot use a simulated provider.");
          }
        }
      }
      if (run.mode === "build" && rules.requirePlanApproval && card.planApproval !== "approved") {
        return blockRemote("Plan approval required: approve this card's Plan Card before starting a build.");
      }
      if (run.mode !== "plan" && (run.mode === "build" || !rules.requirePlanApproval || card.planApproval === "approved")) {
        try {
          checkPrLimit(state, store.countOpenPrCards(card.productSlug), 0, store.countActiveBuilds(card.productSlug));
        } catch (err) {
          if (err instanceof Halt) return blockRemote(err.message);
          throw err;
        }
      }
      let approvedPlan: { runId: string; sha256: string } | null = null;
      if (run.mode !== "plan" && card.planApproval === "approved") {
        const planText = artifacts.currentPlan(card);
        if (!planText && rules.requirePlanApproval) {
          store.updateCard(card.id, { planApproval: "none", planRunId: null });
          return blockRemote("The approved Plan Card is missing or changed. Generate and approve a fresh plan.");
        }
        if (planText && planBlocksWork(planText, rules, card)) {
          return blockRemote(planScopeBlockReason(rules));
        }
        if (planText && card.planRunId) {
          approvedPlan = {
            runId: card.planRunId,
            sha256: createHash("sha256").update(planText).digest("hex")
          };
        }
      }
      const scopeDigest = planScopeDigest(card, manifest);
      // Pinned to a worker by the claim API. The coordinator never executes it, and no local fallback happens.
      const outcome = store.transaction(() => {
        const current = store.getCard(card.id);
        if (!current || store.getActiveRunForCard(card.id)?.id !== id) return "lost" as const;
        if (planInputsChanged(card, current)) return "scope_changed" as const;
        if (approvedPlan && (current.planApproval !== "approved" || current.planRunId !== approvedPlan.runId)) {
          return "approval_changed" as const;
        }
        if (!store.markRunRemote(id, { approvedPlan, planScopeDigest: scopeDigest })) return "lost" as const;
        // Spend approval when queuing an approved remote build, just like local beginBuild.
        if (approvedPlan) store.updateCard(card.id, { planApproval: "pending" });
        return "queued" as const;
      });
      if (outcome === "scope_changed") return blockRemote("Card scope changed during the run. Generate a fresh Plan Card.");
      if (outcome === "approval_changed") return blockRemote("Plan approval changed before the build. Check the Plan Card again.");
      if (outcome === "lost") throw new OrchestratorError("Run could not be queued for a worker.", "remote_unavailable", 409);
      emit(id, "phase", { status: "queued", message: "Waiting for a remote worker to claim this run." });
      return store.getRun(id) ?? state.run;
    }
    const ready = prepare(state);
    const done = ready.then(
      remote => execute(state, remote),
      error => fail(state, error)
    ).finally(() => active.delete(id));
    active.set(id, { controller: state.controller, done });
    // Report preflight blocks synchronously to CLI and HTTP callers, while
    // keeping preflight itself visible to cancellation and server shutdown.
    await ready.catch(() => undefined);
    return store.getRun(id) ?? state.run;
  }

  const cancelRun = (runId: string): boolean => {
    const entry = active.get(runId);
    if (!entry) return false;
    entry.controller.abort();
    return true;
  };

  /** Aborts every active run; provider and verify subprocesses get SIGTERM, then SIGKILL. */
  const cancelAllActiveRuns = (): void => {
    for (const entry of active.values()) entry.controller.abort();
  };

  /** Resolves once every run active at call time has settled, or after `timeoutMs`. */
  const drainActiveRuns = async (timeoutMs = 10_000): Promise<void> => {
    const pending = [...active.values()].map((entry) => entry.done.catch(() => undefined));
    if (!pending.length) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all(pending),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      })
    ]);
    clearTimeout(timer);
  };

  const subscribe = (runId: string, listener: (ev: RunEventRecord) => void): (() => void) => {
    let set = listeners.get(runId);
    if (!set) {
      set = new Set();
      listeners.set(runId, set);
    }
    set.add(listener);
    return () => {
      const s = listeners.get(runId);
      if (!s) return;
      s.delete(listener);
      if (s.size === 0) listeners.delete(runId);
    };
  };

  const waitForRun = async (runId: string): Promise<Run | null> => {
    const entry = active.get(runId);
    if (entry) await entry.done;
    return store.getRun(runId);
  };

  return {
    startRun, cancelRun, cancelAllActiveRuns, drainActiveRuns, subscribe, waitForRun, runsDir,
    getRunArtifacts: artifacts.getRunArtifacts, readArtifact: artifacts.readArtifact,
    writeArtifact: artifacts.writeRunArtifact,
    isPlanCurrent: card => artifacts.currentPlan(card) !== null,
    pendingPlanForCard: card => artifacts.currentPlan(card),
    splittablePlanForCard: card => artifacts.splittablePlan(card),
    sizeExceptionPlanForCard: card => artifacts.sizeExceptionPlan(card)
  };
}
