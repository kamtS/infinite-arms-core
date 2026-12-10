import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  canonicalVendor,
  slugify,
  type ArtifactName,
  type Card,
  type ColumnId,
  type FactoryManifest,
  type ProviderId,
  type RouteConfig,
  type RouteRole,
  type Run,
  type RunArtifacts,
  type RunMode,
  type RunStatus
} from "@infinite-arms/shared";
import type {
  FactoryStore,
  GithubGateway,
  Orchestrator,
  ProviderExecutionResult,
  ProviderRegistry,
  RunEventRecord,
  StartRunOptions
} from "../contracts.js";
import { runCli, sanitizeOutput, scrubEnv, truncateOutput } from "../providers/cli.js";
import { evaluatePaths } from "./protect.js";
import { buildBuilderPrompt, buildPlannerPrompt, buildReviewerPrompt, readAgentsExcerpt } from "./prompts.js";
import { parseVerdict } from "./verdict.js";
import { runVerification, selectVerifyProfiles } from "./verify.js";
import {
  assertRepoReady,
  changedFiles,
  commitAll,
  createWorktree,
  currentBranch,
  describeSnapshotChange,
  diffStat,
  fullDiff,
  headSha,
  isAncestor,
  linkDependencies,
  removeWorktree,
  resolveBaseSha,
  snapshotWorktree,
  worktreePathFor
} from "./worktree.js";

export class OrchestratorError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status: number
  ) {
    super(message);
    this.name = "OrchestratorError";
  }
}

export const ARTIFACT_FILES: Record<ArtifactName, string> = {
  plan: "plan.md",
  diff: "diff-summary.md",
  verification: "verification.txt",
  verdict: "verdict.md",
  pr_preview: "pr-preview.md"
};

const ACTIVE_STATUSES: ReadonlySet<RunStatus> = new Set(["queued", "planning", "building", "verifying", "reviewing"]);
const RUN_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** `<repo>/data/runs`, resolved from this file so it works from src (tsx) and dist alike. */
const DEFAULT_RUNS_DIR = fileURLToPath(new URL("../../../data/runs", import.meta.url));

export interface OrchestratorDeps {
  store: FactoryStore;
  github: GithubGateway;
  providers: ProviderRegistry;
  runsDir?: string;
  mode?: "demo" | "live";
  /** Env used for provider subprocesses and publish credentials. Defaults to process.env. */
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

/** Thrown inside a run to stop it with a specific terminal status. */
class Halt extends Error {
  constructor(
    readonly status: "blocked" | "failed" | "planned",
    message: string
  ) {
    super(message);
  }
}

interface RunState {
  run: Run;
  card: Card;
  manifest: FactoryManifest;
  options: Required<StartRunOptions>;
  demo: boolean;
  runDir: string;
  controller: AbortController;
  linked: string[];
  plan: string;
  changed: string[];
  stat: string;
  verification: string;
  verdict: "PASS" | "FAIL" | null;
  reviewerResult: ProviderExecutionResult | null;
  prUrl: string | null;
  publishNote: string | null;
}

function nowIso(): string {
  return new Date().toISOString();
}

function kindPrefix(kind: Card["kind"]): string {
  return kind === "bug" ? "fix" : kind === "feature" ? "feat" : "chore";
}

/** Demo runs execute every role on the simulated runner, whatever the card is routed to. */
function demoRoute(): RouteConfig {
  return {
    planner: { provider: "demo", model: null },
    builder: { provider: "demo", model: null },
    reviewer: { provider: "demo", model: null }
  };
}

export function createOrchestrator(deps: OrchestratorDeps): FactoryOrchestrator {
  const { store, github, providers } = deps;
  const env = deps.env ?? process.env;
  const orchestratorMode: "demo" | "live" = deps.mode ?? github.mode;
  const runsDir = path.resolve(deps.runsDir ?? env.FACTORY_RUNS_DIR ?? DEFAULT_RUNS_DIR);
  const staleAfterMs = Number(env.FACTORY_STALE_RUN_MS) > 0 ? Number(env.FACTORY_STALE_RUN_MS) : 60 * 60_000;

  const listeners = new Map<string, Set<(ev: RunEventRecord) => void>>();
  const activeByCard = new Map<string, string>();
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
    state.run = store.updateRun(state.run.id, { status }) ?? { ...state.run, status };
    store.updateCard(state.card.id, { latestRunStatus: status });
    emit(state.run.id, "phase", { status, message });
  };

  const moveCard = async (state: RunState, column: ColumnId) => {
    const card = store.getCard(state.card.id);
    if (!card || card.column === column) return;
    const updated = store.updateCard(card.id, { column });
    if (!updated) return;
    state.card = updated;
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

  // ---------- artifacts ----------
  const runDirFor = (runId: string): string => {
    if (!RUN_ID_RE.test(runId)) throw new OrchestratorError("Invalid run id", "invalid_run_id", 400);
    return path.join(runsDir, runId);
  };

  const writeArtifact = (state: RunState, name: ArtifactName, content: string) => {
    const file = path.join(state.runDir, ARTIFACT_FILES[name]);
    writeFileSync(file, truncateOutput(sanitizeOutput(content)), "utf8");
    emit(state.run.id, "artifact", { name, file: ARTIFACT_FILES[name] });
  };

  const getRunArtifacts = (runId: string): RunArtifacts => {
    const dir = runDirFor(runId);
    const has = (n: ArtifactName) => existsSync(path.join(dir, ARTIFACT_FILES[n]));
    return {
      plan: has("plan"),
      diff: has("diff"),
      verification: has("verification"),
      verdict: has("verdict"),
      pr_preview: has("pr_preview")
    };
  };

  const readArtifact = (runId: string, name: ArtifactName): string | null => {
    const fileName = ARTIFACT_FILES[name];
    if (!fileName) return null;
    const file = path.join(runDirFor(runId), fileName);
    return existsSync(file) ? readFileSync(file, "utf8") : null;
  };

  // ---------- finalisation ----------
  const finalize = (
    state: RunState,
    status: RunStatus,
    opts: { error?: string | null; verdict?: "PASS" | "FAIL" | null; prUrl?: string | null } = {}
  ) => {
    const error = opts.error ? sanitizeOutput(opts.error) : null;
    state.run =
      store.updateRun(state.run.id, {
        status,
        error,
        finishedAt: nowIso(),
        ...(opts.verdict !== undefined ? { verdict: opts.verdict } : {}),
        ...(opts.prUrl !== undefined ? { prUrl: opts.prUrl } : {})
      }) ?? state.run;
    store.updateCard(state.card.id, {
      latestRunStatus: status,
      latestError: error,
      ...(opts.verdict !== undefined ? { latestVerdict: opts.verdict } : {}),
      ...(opts.prUrl ? { prUrl: opts.prUrl } : {})
    });
    store.recordActivity({
      productSlug: state.card.productSlug,
      cardId: state.card.id,
      cardTitle: state.card.title,
      kind: "run_finished",
      summary: error ? `${state.run.mode} run ${status}: ${error}` : `${state.run.mode} run ${status}`,
      runStatus: status,
      verdict: opts.verdict ?? state.run.verdict ?? null,
      prUrl: opts.prUrl ?? state.run.prUrl ?? null
    });
    emit(state.run.id, "done", {
      status,
      verdict: state.run.verdict,
      error,
      prUrl: state.run.prUrl
    });
  };

  // ---------- provider calls ----------
  const callProvider = async (
    state: RunState,
    role: RouteRole,
    prompt: string,
    readOnly: boolean,
    cwd: string
  ): Promise<ProviderExecutionResult> => {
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
    if (state.controller.signal.aborted) throw new Halt("failed", "Cancelled.");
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
    const sourceDir = state.demo ? state.manifest.product.checkout : state.run.worktree;
    const prompt = buildPlannerPrompt({
      manifest: state.manifest,
      card: state.card,
      agentsExcerpt: existsSync(sourceDir) ? readAgentsExcerpt(sourceDir) : null,
      verifyProfiles: selectVerifyProfiles(state.manifest, state.card.paths, boardVerifyIds(state.card))
    });
    const result = await readOnlyPhase(state, "planner", prompt);
    state.plan = result.output;
    writeArtifact(state, "plan", result.output);
  };

  const buildPhase = async (state: RunState): Promise<string> => {
    setStatus(state, "building", "Builder is implementing the approved plan.");
    await moveCard(state, "building");
    const prompt = buildBuilderPrompt({
      manifest: state.manifest,
      card: state.card,
      plan: state.plan,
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
      return result.output;
    }

    const wt = state.run.worktree;
    const branchNow = await currentBranch(wt);
    if (branchNow !== state.run.branch) {
      throw new Halt("blocked", `Builder left the factory branch (now on "${branchNow}"). The run was stopped.`);
    }
    if (!(await isAncestor(wt, state.run.baseSha))) {
      throw new Halt("blocked", "Builder rewrote history below the base commit. The run was stopped.");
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
    await commitAll(wt, `${kindPrefix(state.card.kind)}: ${state.card.title}\n\nfactory:card=${state.card.id}\nfactory:run=${state.run.id}`, state.linked);
    const sha = await headSha(wt);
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
    return result.output;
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
    if (state.controller.signal.aborted) throw new Halt("failed", "Cancelled.");
    if (!res.ok) {
      const denied = res.steps.some((s) => s.status === "denied");
      throw new Halt(denied ? "blocked" : "failed", res.failure ?? "Verification failed.");
    }
  };

  const reviewPhase = async (state: RunState): Promise<void> => {
    setStatus(state, "reviewing", "Independent reviewer is checking the change (read-only).");
    const diff = state.demo ? state.stat : await fullDiff(state.run.worktree, state.run.baseSha);
    const prompt = buildReviewerPrompt({
      manifest: state.manifest,
      card: state.card,
      plan: state.plan,
      diffStat: state.stat,
      diff,
      verification: state.verification
    });
    const result = await readOnlyPhase(state, "reviewer", prompt);
    state.reviewerResult = result;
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

  const prTitle = (card: Card) => `${kindPrefix(card.kind)}: ${card.title}`.slice(0, 120);

  const prBody = (state: RunState): string => {
    const { card, run } = state;
    const verificationHeadline = state.verification.split("\n")[0] ?? "(not run)";
    const r = run.route;
    return [
      card.issue ? `Refs #${card.issue.number}` : "No linked issue.",
      "",
      "## Summary",
      (state.plan.match(/## Plain-English Summary\s*\n+([\s\S]*?)(?:\n\s*\n|$)/)?.[1] ?? card.title).trim(),
      "",
      "## Checks",
      `- Verification: ${verificationHeadline}`,
      `- Independent critic: **${state.verdict ?? "not run"}** by ${r.reviewer.provider}${r.reviewer.model ? ` (${r.reviewer.model})` : ""}`,
      "",
      "## Runtime",
      `- Mode: ${state.demo ? "demo (simulated)" : "live"} · auth: ${state.demo ? "demo" : providers.getHealth(r.builder.provider).authMode}`,
      `- Planner: ${r.planner.provider} · Builder: ${r.builder.provider} · Reviewer: ${r.reviewer.provider}`,
      `- Branch: \`${run.branch}\` from \`${run.baseSha || "n/a"}\``,
      "",
      "## Changed files",
      ...(state.changed.length ? state.changed.map((f) => `- ${f}`) : ["- (none)"]),
      "",
      "## Rollback",
      `Close this draft PR and delete \`${run.branch}\`. The factory never merges or deploys; nothing reaches \`${state.manifest.product.defaultBranch}\` until a human merges.`,
      "",
      `<!-- factory:card=${card.id} factory:run=${run.id} -->`
    ].join("\n");
  };

  const publish = async (state: RunState): Promise<void> => {
    const { options, demo } = state;
    const wanted = options.publishPr === true;
    const allowed = wanted && options.dryRun === false && orchestratorMode === "live" && !demo;
    if (!allowed) {
      state.publishNote = !wanted
        ? "Not published: publishPr was not requested."
        : options.dryRun
          ? "Not published: dry run (pass dryRun: false with publishPr: true)."
          : "Not published: demo runs never push.";
      return;
    }
    if (state.verdict !== "PASS") {
      state.publishNote = "Not published: the critic did not pass the change.";
      return;
    }
    const pubEnv = scrubEnv(env, ["SSH_AUTH_SOCK", "GIT_SSH_COMMAND", "GH_TOKEN", "GITHUB_TOKEN", "GH_HOST", "GH_CONFIG_DIR", "XDG_CONFIG_HOME"], {
      GIT_TERMINAL_PROMPT: "0",
      GH_PROMPT_DISABLED: "1"
    });
    const signal = state.controller.signal;
    log(state.run.id, "factory", `Pushing ${state.run.branch} to origin…\n`);
    const push = await runCli({
      bin: "git",
      args: ["push", "--set-upstream", "origin", `${state.run.branch}:${state.run.branch}`],
      cwd: state.run.worktree,
      env: pubEnv,
      signal,
      timeoutMs: 120_000
    });
    if (push.exitCode !== 0) {
      state.publishNote = `Push failed: ${(push.stderr || push.stdout).trim().split("\n").pop() ?? `exit ${push.exitCode}`}`;
      return;
    }
    const bodyFile = path.join(state.runDir, "pr-body.md");
    writeFileSync(bodyFile, prBody(state), "utf8");
    const gh = await runCli({
      bin: env.FACTORY_GH_BIN || "gh",
      args: [
        "pr",
        "create",
        "--draft",
        "--repo",
        state.manifest.product.repo,
        "--base",
        state.manifest.product.defaultBranch,
        "--head",
        state.run.branch,
        "--title",
        prTitle(state.card),
        "--body-file",
        bodyFile
      ],
      cwd: state.run.worktree,
      env: pubEnv,
      signal,
      timeoutMs: 120_000
    });
    const url = gh.stdout.match(/https:\/\/github\.com\/\S+\/pull\/\d+/)?.[0] ?? null;
    if (gh.exitCode !== 0 || !url) {
      state.publishNote = `Draft PR not created: ${(gh.stderr || gh.stdout).trim().split("\n").pop() ?? `exit ${gh.exitCode}`}`;
      return;
    }
    state.prUrl = url;
    state.publishNote = `Draft PR opened: ${url}`;
  };

  const writePrPreview = (state: RunState) => {
    writeArtifact(
      state,
      "pr_preview",
      [
        "# PR preview",
        "",
        `**Title:** ${prTitle(state.card)}`,
        `**Base:** \`${state.manifest.product.defaultBranch}\` ← **Head:** \`${state.run.branch}\` (draft)`,
        `**Repo:** ${state.manifest.product.repo}`,
        `**Publish:** ${state.publishNote ?? "pending"}`,
        "",
        "---",
        "",
        prBody(state)
      ].join("\n")
    );
  };

  // ---------- execution ----------
  const loadPreviousPlan = (card: Card, excludeRunId: string): string | null => {
    const runs = [...store.listRunsForCard(card.id, 50)]
      .filter((r) => r.id !== excludeRunId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    for (const r of runs) {
      const text = readArtifact(r.id, "plan");
      if (text) return text;
    }
    return null;
  };

  const execute = async (state: RunState): Promise<void> => {
    const { manifest } = state;
    const mode = state.run.mode;
    let createdWorktree = false;
    let approvalConsumed = false;
    try {
      state.run = store.updateRun(state.run.id, { startedAt: nowIso() }) ?? state.run;
      emit(state.run.id, "phase", { status: "queued", message: `${mode} run started (${state.demo ? "demo" : "live"}).` });

      if (!state.demo) {
        await createWorktree(manifest.product.checkout, state.run.worktree, state.run.branch, state.run.baseSha);
        createdWorktree = true;
        state.linked = linkDependencies(
          manifest.product.checkout,
          state.run.worktree,
          manifest.verify.map((v) => v.cwd)
        );
        log(state.run.id, "factory", `Worktree ready at ${state.run.worktree} on ${state.run.branch}\n`);
      }

      const plannedTitle = state.card.title;
      const plannedBody = state.card.body;
      const needsApproval =
        manifest.rules.requirePlanApproval && state.card.planApproval !== "approved" && !state.demo;
      const reuseApprovedPlan =
        (mode === "build" || (mode === "full" && manifest.rules.requirePlanApproval && !needsApproval && !state.demo));

      let plannedFresh = false;
      if (reuseApprovedPlan) {
        const previous = loadPreviousPlan(state.card, state.run.id);
        if (previous) {
          state.plan = previous;
          writeArtifact(state, "plan", previous);
        } else {
          await planPhase(state);
          plannedFresh = true;
        }
      } else {
        await planPhase(state);
        plannedFresh = true;
      }

      if (mode === "plan" || (mode === "full" && (needsApproval || (plannedFresh && manifest.rules.requirePlanApproval && !state.demo)))) {
        const latestCard = store.getCard(state.card.id);
        if (latestCard && (latestCard.title !== plannedTitle || latestCard.body !== plannedBody)) {
          finalize(state, "blocked", { error: "Card text changed while planning; generate a fresh Plan Card." });
          return;
        }
        store.updateCard(state.card.id, { planApproval: "pending" });
        const message =
          mode === "plan"
            ? "Plan Card ready for approval."
            : "Plan Card ready. Approve it, then start a build run (plan approval is required before building).";
        emit(state.run.id, "phase", { status: "planned", message });
        finalize(state, "planned");
        return;
      }

      // From here the approval is spent: whatever happens, a later build needs a fresh approval.
      approvalConsumed = true;
      await buildPhase(state);
      await verifyPhase(state);
      await reviewPhase(state);
      await publish(state);
      writePrPreview(state);

      if (state.verdict === "PASS") {
        await moveCard(state, "in_review");
        setStatus(state, "pr_ready", state.prUrl ? `Draft PR ready: ${state.prUrl}` : "PR preview ready.");
        finalize(state, "pr_ready", {
          verdict: "PASS",
          ...(state.prUrl ? { prUrl: state.prUrl } : {}),
          error: state.publishNote && /failed|not created/i.test(state.publishNote) ? state.publishNote : null
        });
      } else {
        finalize(state, "failed", { verdict: "FAIL", error: "Independent reviewer returned VERDICT: FAIL. See verdict.md." });
      }
    } catch (err) {
      if (err instanceof Halt) {
        finalize(state, err.status, { error: err.message });
      } else if (state.controller.signal.aborted) {
        finalize(state, "failed", { error: "Cancelled." });
      } else {
        finalize(state, "failed", { error: `Factory error: ${(err as Error).message}` });
      }
    } finally {
      if (approvalConsumed) {
        // A stale approval must never silently authorise a later, different build.
        // If a build failed/blocked before shipping and a Plan Card exists, drop back to "pending"
        // so the operator can re-approve and retry without regenerating the plan.
        const latest = store.getCard(state.card.id);
        const nextApproval =
          state.run.status !== "pr_ready" && state.plan.trim().length > 0 ? "pending" : "none";
        if (latest && latest.planApproval !== nextApproval) {
          state.card = store.updateCard(state.card.id, { planApproval: nextApproval }) ?? state.card;
        }
      }
      // Plan-only runs leave nothing behind. Build runs keep their branch for the PR or inspection.
      if (createdWorktree && state.run.status === "planned") {
        await removeWorktree(manifest.product.checkout, state.run.worktree, state.run.branch).catch(() => undefined);
      }
    }
  };

  // ---------- preflight ----------
  const preflight = async (
    card: Card,
    manifest: FactoryManifest,
    mode: RunMode,
    configured: RouteConfig,
    demo: boolean
  ): Promise<string | null> => {
    const rules = manifest.rules;

    const audit = evaluatePaths(card.paths, rules.protected);
    if (audit.denied.length) {
      const hit = audit.denied[0]!;
      return `Protected path is off limits: ${hit.path} — ${hit.reason}`;
    }
    if (audit.planOnly.length && mode !== "plan") {
      return `Protected path requires human approval (plan-only): ${audit.planOnly[0]!.reason}`;
    }

    if (mode === "build" && rules.requirePlanApproval && card.planApproval !== "approved") {
      return "Plan approval required: approve this card's Plan Card before starting a build.";
    }

    if (mode !== "plan") {
      const b = configured.builder.provider;
      const r = configured.reviewer.provider;
      const bothDemo = b === "demo" && r === "demo";
      if (!bothDemo && canonicalVendor(b) === canonicalVendor(r)) {
        return `Builder (${b}) and reviewer (${r}) are the same vendor (${canonicalVendor(b)}). Pick a reviewer from a different vendor for an independent review.`;
      }
    }

    if (!demo) {
      const roles: RouteRole[] = mode === "plan" ? ["planner"] : mode === "build" ? ["builder", "reviewer"] : ["planner", "builder", "reviewer"];
      for (const role of roles) {
        const id: ProviderId = configured[role].provider;
        if (id === "demo") continue;
        const health = providers.getHealth(id);
        if (health.state !== "ready") {
          return `${health.label} is not available for the ${role} role: ${health.detail}`;
        }
        if (role === "builder" && !health.supportsWrite) {
          return `${health.label} cannot edit code, so it cannot be the builder. Route the builder to a CLI runner.`;
        }
      }
    }

    if (mode !== "plan") {
      let remote = 0;
      try {
        remote = await github.countOpenFactoryPrs(manifest);
      } catch {
        remote = 0;
      }
      const open = Math.max(store.countOpenPrCards(manifest.product.slug), remote);
      if (open >= rules.maxOpenPrs) {
        return `Open PR limit reached (${open}/${rules.maxOpenPrs}). Merge or close an open factory PR before starting another build.`;
      }
    }

    if (!demo) {
      try {
        await assertRepoReady(manifest.product.checkout);
      } catch (err) {
        return (err as Error).message;
      }
    }
    return null;
  };

  // ---------- public API ----------
  const startRun = async (cardId: string, options: StartRunOptions = {}): Promise<Run> => {
    const card = store.getCard(cardId);
    if (!card) throw new OrchestratorError(`Card ${cardId} not found`, "card_not_found", 404);
    const product = store.getProduct(card.productSlug);
    if (!product) throw new OrchestratorError(`Product ${card.productSlug} not found`, "product_not_found", 404);
    const manifest = product.manifest;

    if (activeByCard.has(cardId)) {
      throw new OrchestratorError("A run is already in progress for this card.", "run_in_progress", 409);
    }
    const stale = store.getActiveRunForCard(cardId);
    if (stale && ACTIVE_STATUSES.has(stale.status)) {
      // Another process (server or CLI) may own it. Only close it out once it has gone silent.
      const events = store.listRunEvents(stale.id);
      const lastSeen = events[events.length - 1]?.createdAt ?? stale.startedAt ?? stale.createdAt;
      const silentFor = Date.now() - Date.parse(lastSeen);
      if (active.has(stale.id) || !(silentFor > staleAfterMs)) {
        throw new OrchestratorError(`Run ${stale.id} is already in progress for this card.`, "run_in_progress", 409);
      }
      store.updateRun(stale.id, {
        status: "failed",
        error: "Interrupted: the run stopped reporting (the factory probably restarted).",
        finishedAt: nowIso()
      });
    }
    activeByCard.set(cardId, "reserving");

    try {
      const mode: RunMode = options.mode ?? "full";
      if (mode !== "plan" && mode !== "build" && mode !== "full") {
        throw new OrchestratorError(`Unknown run mode "${String(mode)}"`, "invalid_mode", 400);
      }
      const resolved: Required<StartRunOptions> = {
        mode,
        dryRun: options.dryRun ?? true,
        publishPr: options.publishPr ?? false
      };
      const configured = card.route ?? manifest.route;
      const demo =
        orchestratorMode === "demo" ||
        (mode === "plan" ? configured.planner.provider === "demo" : configured.builder.provider === "demo");
      const route = demo ? demoRoute() : configured;

      const id = `run_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
      const shortId = id.slice(4, 12);
      const branch = `factory/${slugify(card.title) || "card"}-${shortId}`;
      const runDir = runDirFor(id);

      const checkout = path.resolve(manifest.product.checkout);
      if (runDir === checkout || runDir.startsWith(checkout + path.sep)) {
        throw new OrchestratorError("runsDir must live outside the product checkout.", "runs_dir_in_checkout", 500);
      }

      let blockReason = await preflight(card, manifest, mode, configured, demo);
      let baseSha = "";
      if (!blockReason && !demo) {
        try {
          baseSha = (await resolveBaseSha(manifest.product.checkout, manifest.product.defaultBranch, env.FACTORY_SKIP_FETCH !== "1")).sha;
        } catch (err) {
          blockReason = (err as Error).message;
        }
      }

      const createdAt = nowIso();
      const run = store.createRun({
        id,
        cardId,
        productSlug: card.productSlug,
        mode,
        dryRun: resolved.dryRun,
        status: "queued",
        route,
        branch,
        worktree: demo ? "" : worktreePathFor(manifest.product.checkout, shortId),
        baseSha,
        headSha: null,
        prUrl: null,
        verdict: null,
        error: null,
        startedAt: null,
        finishedAt: null,
        createdAt
      });
      store.updateCard(cardId, { latestRunStatus: "queued", latestError: null });
      mkdirSync(runDir, { recursive: true });

      const state: RunState = {
        run,
        card,
        manifest,
        options: resolved,
        demo,
        runDir,
        controller: new AbortController(),
        linked: [],
        plan: "",
        changed: [],
        stat: "",
        verification: "",
        verdict: null,
        reviewerResult: null,
        prUrl: null,
        publishNote: null
      };

      if (blockReason) {
        emit(id, "phase", { status: "blocked", message: blockReason });
        finalize(state, "blocked", { error: blockReason });
        activeByCard.delete(cardId);
        return store.getRun(id) ?? state.run;
      }

      activeByCard.set(cardId, id);
      const done = execute(state).finally(() => {
        active.delete(id);
        activeByCard.delete(cardId);
      });
      active.set(id, { controller: state.controller, done });
      return store.getRun(id) ?? state.run;
    } catch (err) {
      if (activeByCard.get(cardId) === "reserving") activeByCard.delete(cardId);
      throw err;
    }
  };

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
    startRun, cancelRun, cancelAllActiveRuns, drainActiveRuns, getRunArtifacts, readArtifact, subscribe, waitForRun, runsDir
  };
}
