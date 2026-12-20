import { isActiveRunStatus, planInputsChanged, type Card, type FactoryManifest, type Run } from "@infinite-arms/shared";
import type { BoardAdapter, Orchestrator, StartRunOptions } from "../contracts.js";
import { planScopeDigest } from "../orchestrator/artifacts.js";
import { planBlocksWork } from "../orchestrator/plan-scope.js";
import { isSupportTaggedCard, shouldAutoPlanSupportCard, triageSyncedSupportCard } from "../support/triage.js";
import { createBoardAdapter, type BoardAdapterDeps } from "./adapter.js";
import { redactBoardOutput } from "./external.js";

export interface DaemonDeps extends BoardAdapterDeps {
  manifests: readonly FactoryManifest[];
  orchestrator: Orchestrator & { waitForRun?(id: string): Promise<Run | null> };
  dryRun?: boolean;
  publishPr?: boolean;
  log?: (message: string) => void;
}

export interface DaemonTickSummary {
  synced: number;
  planned: number;
  built: number;
  skipped: number;
  errors: string[];
}

type RunCheckpoint = "started" | "moved" | "delivered";
const checkpointKey = (run: Run, step: RunCheckpoint) => `board-daemon:${run.id}:${step}`;

async function waitForRun(deps: DaemonDeps, run: Run): Promise<Run> {
  if (!isActiveRunStatus(run.status)) return run;
  const { store, orchestrator, signal } = deps;
  const cancel = () => { orchestrator.cancelRun(run.id); };
  signal?.addEventListener("abort", cancel, { once: true });
  if (signal?.aborted) cancel();

  try {
    if (orchestrator.waitForRun) return await orchestrator.waitForRun(run.id) ?? run;

    // Subscribe before reading persisted status so fast runs cannot finish between the two.
    let unsubscribe: (() => void) | undefined;
    try {
      return await new Promise<Run>((resolve) => {
        unsubscribe = orchestrator.subscribe(run.id, (event) => {
          if (event.event === "done") resolve(store.getRun(run.id) ?? run);
        });
        const current = store.getRun(run.id);
        if (current && !isActiveRunStatus(current.status)) resolve(current);
      });
    } finally {
      unsubscribe?.();
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
}

export async function runDaemonTick(deps: DaemonDeps): Promise<DaemonTickSummary> {
  const { store, orchestrator, signal } = deps;
  const summary: DaemonTickSummary = { synced: 0, planned: 0, built: 0, skipped: 0, errors: [] };
  const publishPr = deps.publishPr === true && deps.dryRun === false;
  const hasCheckpoint = (run: Run, step: RunCheckpoint) =>
    store.getIdempotency(checkpointKey(run, step))?.requestHash === run.id;
  const checkpoint = (run: Run, step: RunCheckpoint, data = "{}") => store.saveIdempotency(checkpointKey(run, step), run.id, data);
  // Keep a hash of the attempted scope to distinguish a changed request from
  // a retry, without copying private card text into the checkpoint.
  const runScope = (card: Card, manifest: FactoryManifest) =>
    JSON.stringify({ scope: planScopeDigest(card, manifest) });

  function report(context: string, error: unknown) {
    if (signal?.aborted) return;
    const detail = error instanceof Error ? error.message : "Unknown error";
    const message = redactBoardOutput(`${context}: ${detail}`, deps.env);
    summary.errors.push(message);
    deps.log?.(message);
  }

  async function startRun(manifest: FactoryManifest, card: Card, options: StartRunOptions) {
    const run = await orchestrator.startRun(card.id, options);
    checkpoint(run, "started", runScope(card, manifest));
    return waitForRun(deps, run);
  }

  async function deliver(manifest: FactoryManifest, adapter: BoardAdapter, card: Card, run: Run) {
    if (signal?.aborted || isActiveRunStatus(run.status) || hasCheckpoint(run, "delivered")) return;
    const current = store.getCard(card.id);
    if (!current || store.listRunsForCard(card.id, 1)[0]?.id !== run.id) return;
    if (run.mode === "plan") {
      if (run.status !== "planned") {
        report(`${card.productSlug}/${card.id}`, new Error(`Plan ${run.status} (${run.id}).`));
        checkpoint(run, "delivered");
        return;
      }
      // A delayed delivery must never restore a plan invalidated by a sync or edit.
      if (current.planApproval === "none" || current.planRunId !== run.id) return;
      if (orchestrator.isPlanCurrent && !orchestrator.isPlanCurrent(current)) {
        throw new Error("Plan changed or missing. Generate a fresh Plan Card.");
      }
      const markdown = orchestrator.readArtifact(run.id, "plan");
      if (!markdown?.trim()) throw new Error("Completed plan has no plan.md artifact.");
      await adapter.postPlanCard(manifest, current, markdown);
      summary.planned++;
    } else {
      // The orchestrator already records activity and synchronises GitHub labels.
      // Only external boards need a separate move and result comment.
      if (adapter.kind === "trello" || adapter.kind === "asana") {
        // A retry must not move a repurposed card or attach an unrelated PR.
        const scope = store.getIdempotency(checkpointKey(run, "started"))?.responseJson;
        if (scope && scope !== "{}" && scope !== runScope(current, manifest)) {
          report(`${card.productSlug}/${card.id}`, new Error(`Skipped stale build result (${run.id}).`));
          checkpoint(run, "delivered");
          return;
        }
        if (run.status === "pr_ready" && !hasCheckpoint(run, "moved")) {
          await adapter.moveCard(manifest, current, "in_review");
          checkpoint(run, "moved");
          if (signal?.aborted) return;
          const afterMove = store.getCard(card.id);
          if (!afterMove || planInputsChanged(afterMove, current)) return;
          if (afterMove.column !== "in_review") store.updateCard(card.id, { column: "in_review" });
        }
        const result = {
          runId: run.id, status: run.status, verdict: run.verdict, prUrl: run.prUrl,
          summary: `Build ${run.status}. Critic verdict: ${run.verdict ?? "unavailable"}.`
        };
        await adapter.postResult(manifest, current, result);
      }
      if (run.status === "pr_ready") summary.built++;
      else report(`${card.productSlug}/${card.id}`, new Error(`Build ${run.status} (${run.id}).`));
    }
    checkpoint(run, "delivered");
  }

  async function approve(manifest: FactoryManifest, adapter: BoardAdapter, card: Card, latest?: Run) {
    const approval = await adapter.checkApproval(manifest, card);
    if (!approval.approved || signal?.aborted) return false;
    // Remote history may take several requests. Compare the exact card and plan
    // again under the write lock before granting approval.
    return store.transaction(() => {
      const current = store.getCard(card.id);
      if (!current || current.column !== "ready" || planInputsChanged(current, card)
        || current.planApproval !== card.planApproval || current.planRunId !== card.planRunId
        || store.listRunsForCard(card.id, 1)[0]?.id !== latest?.id || store.getActiveRunForCard(card.id)) return false;
      if (manifest.rules.requirePlanApproval && orchestrator.isPlanCurrent && !orchestrator.isPlanCurrent(current)) return false;
      if (manifest.rules.requirePlanApproval && orchestrator.pendingPlanForCard) {
        const plan = orchestrator.pendingPlanForCard(current);
        if (plan && planBlocksWork(plan, manifest.rules, current)) return false;
      }
      if (current.planApproval !== "approved") {
        if (!store.updateCard(card.id, { planApproval: "approved" })) return false;
        store.recordActivity({
          productSlug: card.productSlug, cardId: card.id, cardTitle: card.title, kind: "plan_approved",
          summary: approval.reason
        });
      }
      return true;
    });
  }

  for (const manifest of deps.manifests) {
    if (signal?.aborted) break;
    const slug = manifest.product.slug;
    const adapter = createBoardAdapter(manifest, deps);
    try {
      await adapter.syncCards(manifest);
      summary.synced++;
    } catch (error) {
      report(slug, error);
      continue;
    }

    for (const initialCard of store.listCards(slug)) {
      if (signal?.aborted) break;
      if (adapter.hasSyncedCard && !adapter.hasSyncedCard(initialCard)) continue;
      if (adapter.kind === "github-issues" && initialCard.issue?.state === "closed") continue;
      if (store.getActiveRunForCard(initialCard.id)) continue;

      try {
        const latest = store.listRunsForCard(initialCard.id, 1)[0];
        const autoPlan = manifest.board.autoPlanIntake && initialCard.column === "intake";
        // A manual plan on an opted-in Intake card is also eligible for delivery.
        const manualPlan = autoPlan && adapter.hasSyncedCard && latest?.mode === "plan" && latest.status === "planned"
          && initialCard.planApproval === "pending" && initialCard.planRunId === latest.id;
        if (latest && (manualPlan || hasCheckpoint(latest, "started"))) {
          await deliver(manifest, adapter, initialCard, latest);
          // A successful build cannot be replayed by moving its card back to Ready.
          // Returning to Intake allows the team to request a new plan.
          if (latest.status === "pr_ready" && initialCard.column !== "intake") continue;
        }

        let card = store.getCard(initialCard.id);
        if (!card || signal?.aborted || (adapter.kind === "github-issues" && card.issue?.state === "closed")) continue;

        const supportCard = isSupportTaggedCard(manifest, card);
        if (
          supportCard &&
          !card.support &&
          card.column === "intake" &&
          manifest.support.enabled &&
          manifest.support.triage.mode !== "off"
        ) {
          const triaged = triageSyncedSupportCard(manifest, card);
          card = store.updateCard(card.id, {
            support: triaged.meta,
            ...(card.priority === "none" ? { priority: triaged.priority } : {})
          }) ?? card;
        }

        const recentHourIso = new Date(Date.now() - 3_600_000).toISOString();
        const recentPlans = store.countRecentRuns?.(slug, "plan", recentHourIso) ?? 0;
        const canAutoPlan = supportCard
          ? shouldAutoPlanSupportCard(manifest, card, recentPlans)
          : manifest.board.autoPlanIntake && card.column === "intake" && card.planApproval === "none";

        if (canAutoPlan) {
          if (latest?.mode === "plan" && (latest.status === "failed" || latest.status === "blocked")
              && store.getIdempotency(checkpointKey(latest, "started"))?.responseJson === runScope(card, manifest)) {
            summary.skipped++;
            continue;
          }
          const run = await startRun(manifest, card, { mode: "plan", dryRun: true, publishPr: false });
          await deliver(manifest, adapter, card, run);
        } else if (card.column === "ready") {
          if (!await approve(manifest, adapter, card, latest)) {
            summary.skipped++;
            continue;
          }
          const run = await startRun(manifest, card, { mode: "build", dryRun: !publishPr, publishPr });
          await deliver(manifest, adapter, card, run);
        }
      } catch (error) {
        report(`${slug}/${initialCard.id}`, error);
      }
    }
  }

  return summary;
}

export function startDaemon(deps: DaemonDeps): () => void {
  const controller = new AbortController();
  const schedule = new Map<number, FactoryManifest[]>();
  for (const manifest of deps.manifests) {
    const interval = manifest.board.pollIntervalSeconds * 1_000;
    const group = schedule.get(interval) ?? [];
    group.push(manifest);
    schedule.set(interval, group);
  }
  const pending = new Set(deps.manifests);
  let running = false;

  const tick = async () => {
    if (running || controller.signal.aborted || !pending.size) return;
    const manifests = [...pending];
    pending.clear();
    running = true;
    try {
      await runDaemonTick({ ...deps, manifests, signal: controller.signal });
    } catch {
      if (!controller.signal.aborted) deps.log?.("Headless daemon tick failed.");
    } finally {
      running = false;
    }
  };

  const timers: ReturnType<typeof setInterval>[] = [];
  const stop = () => {
    controller.abort();
    for (const timer of timers) clearInterval(timer);
    pending.clear();
    deps.signal?.removeEventListener("abort", stop);
  };
  if (!deps.signal?.aborted && schedule.size) {
    deps.signal?.addEventListener("abort", stop, { once: true });
    for (const [interval, group] of schedule) {
      timers.push(setInterval(() => {
        for (const manifest of group) pending.add(manifest);
        void tick();
      }, interval));
    }
    void tick();
  }
  return stop;
}
