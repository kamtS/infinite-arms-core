import { CLI_SPECS } from "./discover.js";
import { sanitizeOutput, truncateOutput } from "./cli.js";
import { blockedResult, modelProblem, runLocalCli, toResult, type ProviderAdapter } from "./types.js";

export function tfcodeArgs(readOnly: boolean, model: string | null): string[] {
  const agent = readOnly ? ["--agent", "plan"] : ["--agent", "build", "--auto"];
  // `--model=<value>` keeps the value glued to its flag.
  return ["run", ...agent, "--format", "json", ...(model ? [`--model=${model}`] : [])];
}

export interface TfcodeParse {
  text: string;
  error: string | null;
  events: number;
}

function stringAt(obj: unknown, ...keys: string[]): string | null {
  let cur: unknown = obj;
  for (const key of keys) {
    if (typeof cur !== "object" || cur === null) return null;
    cur = (cur as Record<string, unknown>)[key];
  }
  return typeof cur === "string" ? cur : null;
}

/**
 * Parse TFCode `--format json` JSONL. Collects assistant text parts and
 * fails closed on any `type: "error"` event. Non-JSON lines are ignored.
 */
export function parseTfcodeJsonl(stdout: string): TfcodeParse {
  const texts: string[] = [];
  let error: string | null = null;
  let events = 0;
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let ev: unknown;
    try {
      ev = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (typeof ev !== "object" || ev === null) continue;
    events += 1;
    const type = stringAt(ev, "type");
    if (type === "error") {
      error =
        stringAt(ev, "error", "data", "message") ??
        stringAt(ev, "error", "message") ??
        stringAt(ev, "error") ??
        stringAt(ev, "message") ??
        "TFCode reported an error event.";
      continue;
    }
    const role = stringAt(ev, "role") ?? stringAt(ev, "message", "role") ?? stringAt(ev, "part", "role");
    if (role && role !== "assistant") continue;
    const partType = stringAt(ev, "part", "type");
    const partText = stringAt(ev, "part", "text");
    if (partText !== null && (partType === null || partType === "text")) {
      const part = (ev as { part?: { synthetic?: unknown } }).part;
      if (part?.synthetic !== true) texts.push(partText);
      continue;
    }
    if (type === "text" || type === "message" || role === "assistant") {
      const direct = stringAt(ev, "text");
      if (direct !== null) texts.push(direct);
    }
  }
  return { text: texts.join("\n").trim(), error, events };
}

export const runTfcode: ProviderAdapter = async (ctx, env) => {
  const problem = modelProblem(ctx.model);
  if (problem) return blockedResult(ctx, problem, "subscription");
  const outcome = await runLocalCli(CLI_SPECS.tfcode, ctx, env, {
    args: tfcodeArgs(ctx.readOnly, ctx.model),
    stdin: ctx.prompt
  });
  if (outcome.kind === "blocked") return outcome.result;
  const parsed = parseTfcodeJsonl(outcome.run.stdout);
  const result = toResult(ctx, outcome.run, parsed.text || undefined);
  if (parsed.error) {
    return {
      ...result,
      ok: false,
      exitCode: result.exitCode === 0 ? 1 : result.exitCode,
      output: truncateOutput(sanitizeOutput(`TFCode error: ${parsed.error}${parsed.text ? `\n\n${parsed.text}` : ""}`))
    };
  }
  if (result.ok && parsed.events > 0 && !parsed.text) {
    return { ...result, ok: false, exitCode: 1, output: "TFCode finished without any assistant text." };
  }
  return result;
};
