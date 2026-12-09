import type { Card, FactoryManifest, Run } from "@infinite-arms/shared";
import type { BoardAdapter, Orchestrator, StartRunOptions } from "../contracts.js";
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

type RunCheckpoint = "started" | "delivered";
const checkpointKey = (run: Run, step: RunCheckpoint) => `board-daemon:${run.id}:${step}`;
const isFinished = (run: Run) =>
  run.status === "planned" || run.status === "pr_ready" || run.status === "failed" || run.status === "blocked";

async function waitForRun(deps: DaemonDeps, run: Run): Promise<Run> {
  if (isFinished(run)) return run;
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
        if (current && isFinished(current)) resolve(current);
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
  const checkpoint = (run: Run, step: RunCheckpoint) => store.saveIdempotency(checkpointKey(run, step), run.id, "{}");

  function report(context: string, error: unknown) {
    if (signal?.aborted) return;
    const detail = error instanceof Error ? error.message : "Unknown error";
    const message = redactBoardOutput(`${context}: ${detail}`, deps.env);
    summary.errors.push(message);
    deps.log?.(message);
  }

  async function startRun(card: Card, options: StartRunOptions) {
    const run = await orchestrator.startRun(card.id, options);
    checkpoint(run, "started");
    return waitForRun(deps, run);
  }

  async function deliver(manifest: FactoryManifest, adapter: BoardAdapter, card: Card, run: Run) {
    if (signal?.aborted || hasCheckpoint(run, "delivered")) return;
    if (run.mode === "plan") {
      if (run.status !== "planned") return;
      const markdown = orchestrator.readArtifact(run.id, "plan");
      if (!markdown?.trim()) throw new Error("Completed plan has no plan.md artifact.");
      await adapter.postPlanCard(manifest, card, markdown);
      if (store.getCard(card.id)?.planApproval === "none") {
        store.updateCard(card.id, { planApproval: "pending" });
      }
      summary.planned++;
    } else {
      await adapter.moveCard(manifest, card, "in_review");
      if (signal?.aborted) return;
      const current = store.getCard(card.id);
      if (current && current.column !== "in_review") {
        store.updateCard(card.id, { column: "in_review" });
        store.recordActivity({
          productSlug: card.productSlug, cardId: card.id, cardTitle: card.title,
          kind: "column_change", fromColumn: current.column, toColumn: "in_review",
          summary: "Moved to in_review after the headless build."
        });
      }
      await adapter.postResult(manifest, card, {
        status: run.status,
        verdict: run.verdict,
        prUrl: run.prUrl,
        summary: `Build ${run.status}. Critic verdict: ${run.verdict ?? "unavailable"}.`
      });
      summary.built++;
    }
    checkpoint(run, "delivered");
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
      if (store.getActiveRunForCard(initialCard.id)) continue;

      try {
        const latest = store.listRunsForCard(initialCard.id, 1)[0];
        if (latest && isFinished(latest) && hasCheckpoint(latest, "started")) {
          await deliver(manifest, adapter, initialCard, latest);
          // A completed build is delivered on later ticks if needed, without starting another run.
          if (latest.mode === "build") continue;
        }

        const card = store.getCard(initialCard.id);
        if (!card || signal?.aborted) continue;
        if (manifest.board.autoPlanIntake && card.column === "intake" && card.planApproval === "none") {
          const run = await startRun(card, { mode: "plan", dryRun: true, publishPr: false });
          await deliver(manifest, adapter, card, run);
        } else if (card.column === "ready") {
          const approval = await adapter.checkApproval(manifest, card);
          if (signal?.aborted) continue;
          if (!approval.approved) {
            summary.skipped++;
            continue;
          }
          // The card may have been moved or picked up while remote approval was being fetched.
          const current = store.getCard(card.id);
          if (!current || current.column !== "ready" || store.getActiveRunForCard(card.id)) continue;
          if (current.planApproval !== "approved") {
            if (!store.updateCard(card.id, { planApproval: "approved" })) continue;
            store.recordActivity({
              productSlug: slug, cardId: card.id, cardTitle: card.title, kind: "plan_approved",
              summary: approval.reason
            });
          }
          const run = await startRun(card, { mode: "build", dryRun: !publishPr, publishPr });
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
