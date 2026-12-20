import { CLI_SPECS } from "./discover.js";
import { blockedResult, modelProblem, runLocalCli, toResult, type ProviderAdapter } from "./types.js";

export const runAntigravity: ProviderAdapter = async (ctx, env) => {
  if (!ctx.readOnly || ctx.role === "builder") {
    return blockedResult(ctx, "Antigravity supports planning and review only.", "subscription");
  }
  const problem = modelProblem(ctx.model);
  if (problem) return blockedResult(ctx, problem, "subscription");

  // Send exactly one turn via stdin. Keep intermediate tool events out of the review and logs.
  const outcome = await runLocalCli(CLI_SPECS.antigravity, {
    ...ctx,
    onLog: (stream, text) => { if (stream === "stderr") ctx.onLog(stream, text); }
  }, env, {
    args: ["--print=", "--input-format", "stream-json", "--output-format", "stream-json",
      "--mode", "plan", "--sandbox", ...(ctx.model ? ["--model", ctx.model] : [])],
    stdin: JSON.stringify({ event: "user", message: { content: ctx.prompt } }) + "\n"
  });
  if (outcome.kind === "blocked") return outcome.result;
  const { run } = outcome;
  // Only the terminal result can supply a verdict, even if earlier steps contain verdict text.
  let response: unknown;
  try {
    const last = JSON.parse(run.stdout.trim().split("\n").at(-1) ?? "");
    if (last?.event === "result" && last.result?.status === "SUCCESS") response = last.result.response;
  } catch {
    // Missing or truncated result. Preserve process errors below.
  }
  const valid = typeof response === "string" ? response.trim() : "";
  const result = toResult(ctx, { ...run, stdout: "" }, valid || "Antigravity returned no successful final response.");
  return valid || !result.ok ? result : { ...result, ok: false, exitCode: 1 };
};
