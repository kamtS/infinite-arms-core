import { canonicalVendor, type Card, type RouteRole } from "@infinite-arms/shared";
import type { ProviderExecutionResult } from "../contracts.js";
import type { WriteArtifact } from "./artifacts.js";
import { checkCancelled, Halt, kindPrefix, type RunServices, type RunState } from "./state.js";
import { evaluatePaths } from "./protect.js";
import { buildBuilderPrompt, buildPlannerPrompt, buildReviewerPrompt, readAgentsExcerpt } from "./prompts.js";
import { parseVerdict } from "./verdict.js";
import { runVerification, selectVerifyProfiles } from "./verify.js";
import {
  changedFiles, commitAll, committedFiles, currentBranch, describeSnapshotChange, diffStat,
  fullDiff, headSha, matchesCommit, snapshotWorktree
} from "./worktree.js";

export function createPhases(services: RunServices, writeArtifact: WriteArtifact) {
  const { store, providers, env, log, setStatus } = services;
  // ---------- provider calls ----------
  const callProvider = async (
    state: RunState,
    role: RouteRole,
    prompt: string,
    readOnly: boolean,
    cwd: string
  ): Promise<ProviderExecutionResult> => {
    checkCancelled(state);
    const slot = state.run.route[role];
    log(state.run.id, "factory", `${role} → ${slot.provider}${slot.model ? ` (${slot.model})` : ""}${readOnly ? " · read-only" : " · write"}\n`);
    const result = await providers.run({
      role,
      provider: slot.provider,
      model: slot.model,
      cwd,
      prompt,
      readOnly,
      signal: state.controller.signal,
      onLog: (stream, text) => log(state.run.id, role, text, stream),
      cardTitle: state.card.title,
      productSlug: state.card.productSlug
    });
    checkCancelled(state);
    if (!state.demo && result.simulated) throw new Halt("blocked", "A live run cannot accept simulated results.");
    if (result.blockedReason) throw new Halt("blocked", `${role} (${slot.provider}) blocked: ${result.blockedReason}`);
    if (!result.ok) {
      const lines = result.output.split("\n").map((l) => l.trim()).filter(Boolean);
      const first = lines[0] ?? `exit ${result.exitCode}`;
      const detail = lines.slice(1).find((l) => l !== "--- stderr ---");
      const summary = detail && /^Exited with code \d+\.?$/.test(first) ? `${first} ${detail}` : first;
      throw new Halt("failed", `${role} (${slot.provider}) failed: ${summary.slice(0, 300)}`);
    }
    return result;
  };

  /** Run a read-only phase and fail closed if the worktree changed underneath it. */
  const readOnlyPhase = async (state: RunState, role: RouteRole, prompt: string): Promise<ProviderExecutionResult> => {
    if (state.demo) return callProvider(state, role, prompt, true, state.runDir);
    const before = await snapshotWorktree(state.run.worktree, state.linked);
    const result = await callProvider(state, role, prompt, true, state.run.worktree);
    const after = await snapshotWorktree(state.run.worktree, state.linked);
    if (before !== after) {
      throw new Halt(
        "blocked",
        `Read-only ${role} (${state.run.route[role].provider}) modified the worktree: ${describeSnapshotChange(before, after)}. The run was stopped.`
      );
    }
    return result;
  };

  // ---------- phases ----------
  const boardVerifyIds = (card: Card): string[] => store.getBoard(card.productSlug, card.boardId)?.verify ?? [];

  const planPhase = async (state: RunState): Promise<void> => {
    setStatus(state, "planning", "Planner is drafting the Plan Card (read-only).");
    const prompt = buildPlannerPrompt({
      manifest: state.manifest,
      card: state.card,
      agentsExcerpt: state.demo ? null : readAgentsExcerpt(state.run.worktree),
      verifyProfiles: selectVerifyProfiles(state.manifest, state.card.paths, boardVerifyIds(state.card))
    });
    const result = await readOnlyPhase(state, "planner", prompt);
    state.plan = writeArtifact(state, "plan", result.output);
    if (!state.plan.trim()) throw new Halt("failed", "Planner returned an empty Plan Card.");
  };

  const buildPhase = async (state: RunState): Promise<void> => {
    const prompt = buildBuilderPrompt({
      manifest: state.manifest,
      card: state.card,
      plan: state.plan,
      bundledCards: state.bundledCards,
      branch: state.run.branch,
      verifyProfiles: selectVerifyProfiles(state.manifest, state.card.paths, boardVerifyIds(state.card))
    });
    const cwd = state.demo ? state.runDir : state.run.worktree;
    const result = await callProvider(state, "builder", prompt, false, cwd);

    if (state.demo) {
      state.changed = [...state.card.paths];
      state.stat = result.output;
      writeArtifact(
        state,
        "diff",
        [
          `# Diff summary — ${state.card.title}`,
          "",
          "Runtime: demo (simulated, no repository files changed)",
          "",
          result.output
        ].join("\n")
      );
      return;
    }

    const wt = state.run.worktree;
    const branchNow = await currentBranch(wt);
    if (branchNow !== state.run.branch) {
      throw new Halt("blocked", `Builder left the factory branch (now on "${branchNow}"). The run was stopped.`);
    }
    if (await headSha(wt) !== state.run.baseSha) {
      throw new Halt("blocked", "Builder changed HEAD. Only the factory may commit the reviewed changes.");
    }
    const changed = await changedFiles(wt, state.run.baseSha, state.linked);
    if (changed.length === 0) {
      throw new Halt("failed", "Builder finished without changing any files.");
    }
    const audit = evaluatePaths(changed, state.manifest.rules.protected);
    if (audit.denied.length || audit.planOnly.length) {
      const hit = audit.denied[0] ?? audit.planOnly[0]!;
      const kind = audit.denied.length ? "a protected path" : "a plan-only path";
      throw new Halt(
        "blocked",
        `Builder touched ${kind}: ${hit.path} — ${hit.reason} Nothing was committed; inspect ${wt}.`
      );
    }
    checkCancelled(state);
    await commitAll(wt, `${kindPrefix(state.card.kind)}: ${state.card.title}\n\nfactory:card=${state.card.id}\nfactory:run=${state.run.id}`, state.linked);
    const sha = await headSha(wt);
    // Staging filters and commit hooks can change the final set of paths.
    const actual = await committedFiles(wt, state.run.baseSha);
    if (sha === state.run.baseSha || !await matchesCommit(wt, state.run.branch, sha) ||
        JSON.stringify(actual) !== JSON.stringify(changed)) {
      throw new Halt("blocked", "The committed change differs from the files checked before commit.");
    }
    state.run = store.updateRun(state.run.id, { headSha: sha }) ?? state.run;
    state.changed = changed;
    state.stat = await diffStat(wt, state.run.baseSha);
    writeArtifact(
      state,
      "diff",
      [
        `# Diff summary — ${state.card.title}`,
        "",
        `Branch: \`${state.run.branch}\``,
        `Base: \`${state.run.baseSha}\` → Head: \`${sha}\``,
        "",
        "## Changed files",
        ...changed.map((f) => `- ${f}`),
        "",
        "## Stat",
        "```",
        state.stat.trim(),
        "```",
        "",
        "## Builder notes",
        result.output.slice(0, 20_000)
      ].join("\n")
    );
  };

  const verifyPhase = async (state: RunState): Promise<void> => {
    setStatus(state, "verifying", "Running the product's verification commands.");
    const profiles = selectVerifyProfiles(state.manifest, state.changed, boardVerifyIds(state.card));
    const res = await runVerification({
      profiles,
      worktree: state.demo ? state.runDir : state.run.worktree,
      denyCommands: state.manifest.rules.denyCommands,
      signal: state.controller.signal,
      onLog: (stream, text) => log(state.run.id, "factory", text, stream),
      env,
      simulate: state.demo
    });
    state.verification = res.text;
    writeArtifact(state, "verification", res.text);
    checkCancelled(state);
    if (!res.ok) {
      const denied = res.steps.some((s) => s.status === "denied");
      throw new Halt(denied ? "blocked" : "failed", res.failure ?? "Verification failed.");
    }
  };

  const reviewPhase = async (state: RunState): Promise<void> => {
    setStatus(state, "reviewing", "Independent reviewer is checking the change (read-only).");
    if (!state.demo && (!state.run.headSha || !await matchesCommit(state.run.worktree, state.run.branch, state.run.headSha))) {
      throw new Halt("blocked", "Verification changed the branch, commit or tracked files. Review was skipped.");
    }
    const diff = state.demo ? state.stat : await fullDiff(state.run.worktree, state.run.baseSha);
    const prompt = buildReviewerPrompt({
      manifest: state.manifest,
      card: state.card,
      plan: state.plan,
      bundledCards: state.bundledCards,
      diffStat: state.stat,
      diff,
      verification: state.verification
    });
    const result = await readOnlyPhase(state, "reviewer", prompt);
    state.verdict = parseVerdict(result.output);
    state.run = store.updateRun(state.run.id, { verdict: state.verdict }) ?? state.run;
    const slot = state.run.route.reviewer;
    writeArtifact(
      state,
      "verdict",
      [
        `# Critic verdict: ${state.verdict}`,
        "",
        `Reviewer: ${slot.provider}${slot.model ? ` (${slot.model})` : ""} · auth: ${result.authMode}${result.simulated ? " · simulated" : ""}`,
        `Builder: ${state.run.route.builder.provider} · vendor check: ${canonicalVendor(state.run.route.builder.provider)} ≠ ${canonicalVendor(slot.provider)}${state.demo ? " (demo)" : ""}`,
        "",
        "---",
        "",
        result.output
      ].join("\n")
    );
  };

  return { planPhase, buildPhase, verifyPhase, reviewPhase };
}
