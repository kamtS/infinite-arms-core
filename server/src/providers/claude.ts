import { CLI_SPECS } from "./discover.js";
import { blockedResult, modelProblem, runLocalCli, toResult, type ProviderAdapter } from "./types.js";

export function claudeArgs(readOnly: boolean, model: string | null): string[] {
  const base = ["-p", "--no-session-persistence", "--output-format", "text"];
  const perms = readOnly
    ? ["--permission-mode", "plan"]
    : ["--permission-mode", "acceptEdits", "--permission-prompts", "none"];
  return [...base, ...perms, ...(model ? ["--model", model] : [])];
}

export const runClaude: ProviderAdapter = async (ctx, env) => {
  const problem = modelProblem(ctx.model);
  if (problem) return blockedResult(ctx, problem, "subscription");
  const outcome = await runLocalCli(CLI_SPECS.claude, ctx, env, {
    args: claudeArgs(ctx.readOnly, ctx.model),
    stdin: ctx.prompt
  });
  if (outcome.kind === "blocked") return outcome.result;
  return toResult(ctx, outcome.run);
};
