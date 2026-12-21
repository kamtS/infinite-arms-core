import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ArtifactName, Card, FactoryManifest, RunArtifacts } from "@infinite-arms/shared";
import type { FactoryStore, RunEventRecord } from "../contracts.js";
import { sanitizeOutput, truncateOutput } from "../providers/cli.js";
import { OrchestratorError, type RunState } from "./state.js";

export const ARTIFACT_FILES: Record<ArtifactName, string> = {
  plan: "plan.md",
  diff: "diff-summary.md",
  verification: "verification.txt",
  verdict: "verdict.md",
  pr_preview: "pr-preview.md"
};

export function planDigest(card: Card, manifest: FactoryManifest, text: string): string {
  const { repo, checkout, defaultBranch } = manifest.product;
  const scope = [repo, checkout, defaultBranch, card.id, card.boardId, card.title, card.body, card.kind, card.paths];
  return createHash("sha256").update(JSON.stringify(scope)).update(text).digest("hex");
}

export function planScopeDigest(card: Card, manifest: FactoryManifest): string {
  return planDigest(card, manifest, "");
}

export function createArtifacts(
  runsDir: string,
  store: FactoryStore,
  demo: boolean,
  emit: (id: string, event: RunEventRecord["event"], data: Record<string, unknown>) => void
) {
  function runDirFor(runId: string): string {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(runId)) throw new OrchestratorError("Invalid run id", "invalid_run_id", 400);
    return path.join(runsDir, runId);
  }

  function writeRunArtifact(runId: string, name: ArtifactName, content: string): string {
    const dir = runDirFor(runId);
    mkdirSync(dir, { recursive: true });
    const file = ARTIFACT_FILES[name];
    const saved = truncateOutput(sanitizeOutput(content));
    writeFileSync(path.join(dir, file), saved, "utf8");
    emit(runId, "artifact", { name, file });
    return saved;
  }

  function writeArtifact(state: RunState, name: ArtifactName, content: string): string {
    return writeRunArtifact(state.run.id, name, content);
  }

  function getRunArtifacts(runId: string): RunArtifacts {
    const dir = runDirFor(runId);
    const has = (n: ArtifactName) => existsSync(path.join(dir, ARTIFACT_FILES[n]));
    return { plan: has("plan"), diff: has("diff"), verification: has("verification"), verdict: has("verdict"), pr_preview: has("pr_preview") };
  }

  function readArtifact(runId: string, name: ArtifactName): string | null {
    if (!Object.hasOwn(ARTIFACT_FILES, name)) return null;
    const file = path.join(runDirFor(runId), ARTIFACT_FILES[name]);
    try {
      return readFileSync(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  // Always load the precise document offered for approval. A newer failed
  // attempt, older plan, or copied build artifact cannot stand in for it.
  function currentPlan(card: Card): string | null {
    if (!card.planRunId || card.planApproval === "none") return null;
    const run = store.getRun(card.planRunId);
    const excepted = run?.status === "blocked" && card.sizeException?.planRunId === run.id;
    if (!run || run.cardId !== card.id || (run.status !== "planned" && !excepted) || !run.planDigest) return null;
    if ((run.route.planner.provider === "demo") !== demo) return null;
    const manifest = store.getProduct(card.productSlug)?.manifest;
    const text = readArtifact(run.id, "plan");
    return manifest && text && run.planDigest === planDigest(card, manifest, text) ? text : null;
  }

  /**
   * The plan a person can split: the pending plan, or the plan of the card's latest run when that run
   * was blocked (a too-large plan halts as "blocked" and never becomes pending). The split children are
   * intake cards that get their own plans, so a blocked plan needs no digest guard.
   */
  function splittablePlan(card: Card): string | null {
    const pending = currentPlan(card);
    if (pending) return pending;
    const [latest] = store.listRunsForCard(card.id, 1);
    if (!latest || latest.status !== "blocked" || latest.mode === "build") return null;
    if ((latest.route.planner.provider === "demo") !== demo) return null;
    return readArtifact(latest.id, "plan");
  }

  /** A size exception covers a saved plan revision: the pending plan, or the latest blocked plan with a matching digest. */
  function sizeExceptionPlan(card: Card): { runId: string; markdown: string } | null {
    const pending = currentPlan(card);
    if (pending && card.planRunId) return { runId: card.planRunId, markdown: pending };
    const [latest] = store.listRunsForCard(card.id, 1);
    if (!latest || latest.status !== "blocked" || latest.mode === "build" || !latest.planDigest) return null;
    if ((latest.route.planner.provider === "demo") !== demo) return null;
    const manifest = store.getProduct(card.productSlug)?.manifest;
    const markdown = readArtifact(latest.id, "plan");
    return manifest && markdown && latest.planDigest === planDigest(card, manifest, markdown)
      ? { runId: latest.id, markdown } : null;
  }

  return { runDirFor, writeArtifact, writeRunArtifact, getRunArtifacts, readArtifact, currentPlan, splittablePlan, sizeExceptionPlan };
}

export type WriteArtifact = ReturnType<typeof createArtifacts>["writeArtifact"];
