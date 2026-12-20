import { canonicalVendor, isLiveRunner, type RouteRole } from "@infinite-arms/shared";
import type { GithubGateway, ProviderRegistry } from "../contracts.js";
import { evaluatePaths } from "./protect.js";
import { planBlocksWork, planScopeBlockReason } from "./plan-scope.js";
import { Halt, type RunState } from "./state.js";
import { assertRepoReady, resolveBaseSha } from "./worktree.js";

export function needsSignoff({ run, demo, manifest, card }: RunState): boolean {
  return run.mode === "plan" || (run.mode === "full" && !demo && manifest.rules.requirePlanApproval && card.planApproval !== "approved");
}

export function checkRoutes(state: RunState, providers: ProviderRegistry): void {
  const { card, run, demo, manifest } = state;
  const { rules } = manifest;
  const paths = evaluatePaths(card.paths, rules.protected);
  const hit = paths.denied[0];
  if (hit) throw new Halt("blocked", `Protected path is off limits: ${hit.path} — ${hit.reason}`);
  if (paths.planOnly.length && run.mode !== "plan") {
    throw new Halt("blocked", `Protected path requires human approval (plan-only): ${paths.planOnly[0]!.reason}`);
  }
  if (run.mode === "build" && rules.requirePlanApproval && card.planApproval !== "approved") {
    throw new Halt("blocked", "Plan approval required: approve this card's Plan Card before starting a build.");
  }
  if (run.mode !== "plan" && state.plan && planBlocksWork(state.plan, rules, card)) {
    throw new Halt("blocked", planScopeBlockReason(rules));
  }

  const b = card.route.builder.provider;
  const r = card.route.reviewer.provider;
  if (run.mode !== "plan" && b !== "demo" && canonicalVendor(b) === canonicalVendor(r)) {
    throw new Halt("blocked", `Builder (${b}) and reviewer (${r}) are the same vendor (${canonicalVendor(b)}). Pick a reviewer from a different vendor for an independent review.`);
  }
  if (demo) return;
  const roles: RouteRole[] = [];
  if (!state.plan) roles.push("planner");
  if (!needsSignoff(state)) roles.push("builder", "reviewer");
  for (const role of roles) {
    const id = run.route[role].provider;
    if (id === "demo") throw new Halt("blocked", "A live run cannot use a simulated provider.");
    const health = providers.getHealth(id);
    if (health.state !== "ready") {
      throw new Halt("blocked", `${health.label} is not available for the ${role} role: ${health.detail}`);
    }
    if (!isLiveRunner(id)) {
      throw new Halt("blocked", `${health.label} supports detection only. Choose a runnable CLI for ${role}.`);
    }
    if (role === "builder" && !health.supportsWrite) {
      throw new Halt("blocked", `${health.label} cannot edit code, so it cannot be the builder. Route the builder to a CLI runner.`);
    }
  }
}

export async function openRemotePrs(state: RunState, github: GithubGateway): Promise<number> {
  try {
    return await github.countOpenFactoryPrs(state.manifest);
  } catch {
    if (state.publishPr && !state.run.dryRun && !state.demo) {
      throw new Halt("blocked", "Could not confirm the open PR count. Check GitHub access before publishing.");
    }
    return 0;
  }
}

export function checkPrLimit(state: RunState, local: number, remote: number, building = 0): void {
  const limit = state.manifest.rules.maxOpenPrs;
  const open = Math.max(local, remote) + building;
  if (open >= limit && building) {
    throw new Halt("blocked", `Open PR limit reached (${open}/${limit}), including ${building} builds in progress.`);
  }
  if (open >= limit) {
    throw new Halt("blocked", `Open PR limit reached (${open}/${limit}). Merge or close an open factory PR before starting another build.`);
  }
}

export async function resolveCheckout(state: RunState, env: NodeJS.ProcessEnv): Promise<string> {
  const { checkout, defaultBranch } = state.manifest.product;
  try {
    await assertRepoReady(checkout);
    return (await resolveBaseSha(checkout, defaultBranch, env.FACTORY_SKIP_FETCH !== "1")).sha;
  } catch (error) {
    throw new Halt("blocked", (error as Error).message);
  }
}
