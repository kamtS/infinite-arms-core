import { writeFileSync } from "node:fs";
import path from "node:path";
import type { Card } from "@infinite-arms/shared";
import { runCli, sanitizeOutput, scrubEnv } from "../providers/cli.js";
import type { WriteArtifact } from "./artifacts.js";
import { checkCancelled, Halt, kindPrefix, type RunServices, type RunState } from "./state.js";
import { matchesCommit } from "./worktree.js";

export function createDelivery({ providers, env, log }: RunServices, writeArtifact: WriteArtifact) {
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
    const wanted = state.publishPr;
    const allowed = wanted && !state.run.dryRun && !state.demo;
    if (!allowed) {
      state.publishNote = !wanted
        ? "Not published: publishPr was not requested."
        : state.run.dryRun
          ? "Not published: dry run (pass dryRun: false with publishPr: true)."
          : "Not published: demo runs never push.";
      return;
    }
    if (state.verdict !== "PASS") {
      state.publishNote = "Not published: the critic did not pass the change.";
      return;
    }
    checkCancelled(state);
    const { headSha, branch } = state.run;
    if (!headSha || !await matchesCommit(state.run.worktree, branch, headSha)) {
      throw new Halt("blocked", "The reviewed branch changed before publication.");
    }
    const pubEnv = scrubEnv(env, ["SSH_AUTH_SOCK", "GIT_SSH_COMMAND", "GH_TOKEN", "GITHUB_TOKEN", "GH_HOST", "GH_CONFIG_DIR", "XDG_CONFIG_HOME"], {
      GIT_TERMINAL_PROMPT: "0",
      GH_PROMPT_DISABLED: "1"
    });
    const signal = state.controller.signal;
    log(state.run.id, "factory", `Pushing ${state.run.branch} to origin…\n`);
    const push = await runCli({
      bin: "git",
      args: ["push", "origin", `${headSha}:refs/heads/${branch}`],
      cwd: state.run.worktree,
      env: pubEnv,
      signal,
      timeoutMs: 120_000
    });
    checkCancelled(state);
    if (push.exitCode !== 0 || push.timedOut) {
      state.publishNote = `Push failed: ${(push.stderr || push.stdout).trim().split("\n").pop() ?? `exit ${push.exitCode}`}`;
      return;
    }
    const bodyFile = path.join(state.runDir, "pr-body.md");
    writeFileSync(bodyFile, sanitizeOutput(prBody(state)), "utf8");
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
        sanitizeOutput(prTitle(state.card)),
        "--body-file",
        bodyFile
      ],
      cwd: state.run.worktree,
      env: pubEnv,
      signal,
      timeoutMs: 120_000
    });
    checkCancelled(state);
    const url = gh.stdout.match(/https:\/\/github\.com\/\S+\/pull\/\d+/)?.[0] ?? null;
    if (gh.exitCode !== 0 || gh.timedOut || !url) {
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

  return async (state: RunState): Promise<void> => {
    await publish(state);
    writePrPreview(state);
  };
}
