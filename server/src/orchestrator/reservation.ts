import { randomUUID } from "node:crypto";
import path from "node:path";
import { slugify, type RouteConfig } from "@infinite-arms/shared";
import type { FactoryStore, StartRunOptions } from "../contracts.js";
import { OrchestratorError, type RunState } from "./state.js";
import { worktreePathFor } from "./worktree.js";

const demoRoute: RouteConfig = {
  planner: { provider: "demo", model: null },
  builder: { provider: "demo", model: null },
  reviewer: { provider: "demo", model: null }
};

interface ReservationDeps {
  store: FactoryStore;
  demo: boolean;
  staleAfterMs: number;
  runDirFor(id: string): string;
  isLocal(id: string): boolean;
}

// Claim a durable slot before any network calls. A CLI and server sharing
// SQLite must not both observe an idle card and consume the same approval.
export function reserveRun(deps: ReservationDeps, cardId: string, options: StartRunOptions): RunState {
  const { store, demo, staleAfterMs } = deps;
  const mode = options.mode ?? "full";
  if (mode !== "plan" && mode !== "build" && mode !== "full") {
    throw new OrchestratorError(`Unknown run mode "${String(mode)}"`, "invalid_mode", 400);
  }
  if (options.planner && mode !== "plan") {
    throw new OrchestratorError("A planner override requires plan mode.", "invalid_mode", 400);
  }

  return store.transaction(() => {
    const card = store.getCard(cardId);
    if (!card) throw new OrchestratorError(`Card ${cardId} not found`, "card_not_found", 404);
    const manifest = store.getProduct(card.productSlug)?.manifest;
    if (!manifest) throw new OrchestratorError(`Product ${card.productSlug} not found`, "product_not_found", 404);

    store.expireLeases();
    const stale = store.getActiveRunForCard(cardId);
    if (stale) {
      const lease = store.getRunLease(stale.id);
      const lastSeen = store.lastRunEventAt(stale.id) ?? stale.startedAt ?? stale.createdAt;
      if (lease?.remote || deps.isLocal(stale.id) || !(Date.now() - Date.parse(lastSeen) > staleAfterMs)) {
        throw new OrchestratorError(`Run ${stale.id} is already in progress for this card.`, "run_in_progress", 409);
      }
      const error = "Interrupted: the run stopped reporting (the factory probably restarted).";
      store.updateRun(stale.id, { status: "failed", error, finishedAt: new Date().toISOString() });
      store.appendRunEvent(stale.id, "done", { status: "failed", error, verdict: stale.verdict, prUrl: stale.prUrl });
    }

    const id = `run_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const shortId = id.slice(4, 12);
    const runDir = deps.runDirFor(id);
    const checkout = path.resolve(manifest.product.checkout);
    if (runDir === checkout || runDir.startsWith(checkout + path.sep)) {
      throw new OrchestratorError("runsDir must live outside the product checkout.", "runs_dir_in_checkout", 500);
    }

    const route = options.planner ? { ...card.route, planner: options.planner } : card.route;
    const run = store.createRun({
      id, cardId, productSlug: card.productSlug, mode,
      dryRun: options.dryRun ?? true,
      publishPr: !demo && mode !== "plan" && options.publishPr === true,
      status: "queued",
      route: demo ? demoRoute : route,
      branch: `factory/${slugify(card.title) || "card"}-${shortId}`,
      worktree: demo ? "" : worktreePathFor(checkout, shortId),
      baseSha: options.baseSha ?? "", headSha: null, prUrl: null, verdict: null, error: null,
      startedAt: null, finishedAt: null, createdAt: new Date().toISOString()
    });
    store.updateCard(cardId, { latestRunStatus: "queued", latestError: null, latestVerdict: null });
    return {
      run, card, manifest, demo, runDir, publishPr: options.publishPr === true,
      controller: new AbortController(), linked: [], plan: "", bundledCards: [], changed: [], stat: "",
      verification: "", verdict: null, prUrl: null, publishNote: null
    };
  });
}
