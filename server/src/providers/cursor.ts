import { CLI_SPECS } from "./discover.js";
import { blockedResult, modelProblem, runLocalCli, toResult, type ProviderAdapter } from "./types.js";

export function cursorArgs(readOnly: boolean, model: string | null): string[] {
  const mode = readOnly ? ["--mode", "plan"] : ["--force"];
  return ["agent", "-p", "--output-format", "text", ...mode, ...(model ? ["--model", model] : [])];
}

export const runCursor: ProviderAdapter = async (ctx, env) => {
  const problem = modelProblem(ctx.model);
  if (problem) return blockedResult(ctx, problem, "subscription");
  const outcome = await runLocalCli(CLI_SPECS.cursor, ctx, env, {
    args: cursorArgs(ctx.readOnly, ctx.model),
    stdin: ctx.prompt
  });
  if (outcome.kind === "blocked") return outcome.result;
  return toResult(ctx, outcome.run);
};
