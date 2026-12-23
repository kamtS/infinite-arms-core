import { CLI_SPECS } from "./discover.js";
import { blockedResult, modelProblem, runLocalCli, toResult, type ProviderAdapter } from "./types.js";

// Headless plan mode auto-denies command tools, and a turn that tries one ends with an empty response.
export const ANTIGRAVITY_NO_TOOLS_NOTE =
  "No shell commands are available in this session. Judge only from the text above; do not run commands or open tools.";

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
    stdin: JSON.stringify({ event: "user", message: { content: `${ctx.prompt}\n\n${ANTIGRAVITY_NO_TOOLS_NOTE}` } }) + "\n"
  });
  if (outcome.kind === "blocked") return outcome.result;
  const { run } = outcome;
  // Only the terminal result can supply a verdict, even if earlier steps contain verdict text.
  let response: unknown;
  let why = "no result event in the output";
  const lines = run.stdout.trim().split("\n").filter((line) => line.trim());
  const last = parseEvent(lines.at(-1));
  if (last?.event === "result") {
    const status = String(last.result?.status ?? "missing").slice(0, 40);
    if (last.result?.status === "SUCCESS") response = last.result.response;
    const detail = [last.result?.error, last.result?.message].find((v) => typeof v === "string" && v.trim());
    const empty = last.result?.status === "SUCCESS" ? " with an empty response" : "";
    why = `result status ${status}${empty}${typeof detail === "string" ? `: ${detail.trim().slice(0, 500)}` : ""}`;
  } else if (lines.length) {
    why = `last event was ${last ? `"${String(last.event ?? "unknown").slice(0, 40)}"` : "not JSON"} after ${lines.length} line(s)`;
  }
  const valid = typeof response === "string" ? response.trim() : "";
  const result = toResult(ctx, { ...run, stdout: "" }, valid || `Antigravity returned no successful final response (${why}).`);
  return valid || !result.ok ? result : { ...result, ok: false, exitCode: 1 };
};

function parseEvent(line: string | undefined): { event?: unknown; result?: { status?: unknown; response?: unknown; error?: unknown; message?: unknown } } | undefined {
  try {
    const parsed = JSON.parse(line ?? "");
    return parsed && typeof parsed === "object" ? parsed : undefined;
  } catch {
    return undefined;
  }
}
