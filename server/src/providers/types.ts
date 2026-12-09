import type { ProviderExecutionResult, ProviderRunContext } from "../contracts.js";
import { runCli, sanitizeOutput, scrubEnv, truncateOutput, type RunCliResult } from "./cli.js";
import { resolveBinary, type CliProviderSpec } from "./discover.js";

export type ProviderAdapter = (ctx: ProviderRunContext, env: NodeJS.ProcessEnv) => Promise<ProviderExecutionResult>;

/** Exit code used when a provider refuses to start (missing binary, bad model, policy). */
export const BLOCKED_EXIT_CODE = 126;

const DEFAULT_WRITE_TIMEOUT_MS = 45 * 60_000;
const DEFAULT_READ_TIMEOUT_MS = 20 * 60_000;

export function phaseTimeoutMs(env: NodeJS.ProcessEnv, readOnly: boolean): number {
  const raw = Number(env.FACTORY_PROVIDER_TIMEOUT_MS);
  if (Number.isFinite(raw) && raw > 0) return raw;
  return readOnly ? DEFAULT_READ_TIMEOUT_MS : DEFAULT_WRITE_TIMEOUT_MS;
}

export function blockedResult(
  ctx: Pick<ProviderRunContext, "provider" | "model">,
  reason: string,
  authMode: ProviderExecutionResult["authMode"]
): ProviderExecutionResult {
  return {
    ok: false,
    output: "",
    exitCode: BLOCKED_EXIT_CODE,
    provider: ctx.provider,
    model: ctx.model,
    authMode,
    blockedReason: reason
  };
}

/** Model names are passed as argv values; refuse anything that could be read as a flag. */
export function modelProblem(model: string | null): string | null {
  if (model === null) return null;
  if (!model.trim()) return "Model name is empty.";
  if (model.startsWith("-")) return `Model "${model}" looks like a command-line flag and was refused.`;
  if (/[\s\u0000-\u001f]/.test(model)) return `Model "${model}" contains whitespace or control characters.`;
  return null;
}

export interface LocalRunPlan {
  args: string[];
  stdin: string;
  /** Extra env (beyond the spec's passthrough keys), e.g. config overrides. */
  envOverrides?: Record<string, string>;
}

export type LocalRunOutcome =
  | { kind: "blocked"; result: ProviderExecutionResult }
  | { kind: "ran"; run: RunCliResult; bin: string };

/** Resolve the binary, scrub the env, and run it with an argv vector. */
export async function runLocalCli(
  spec: CliProviderSpec,
  ctx: ProviderRunContext,
  env: NodeJS.ProcessEnv,
  plan: LocalRunPlan
): Promise<LocalRunOutcome> {
  const bin = resolveBinary(spec, env);
  if (!bin) {
    return {
      kind: "blocked",
      result: blockedResult(
        ctx,
        `${spec.label} is not installed (\`${spec.binName}\` not found; set ${spec.overrideEnv} to override).`,
        "subscription"
      )
    };
  }
  const run = await runCli({
    bin,
    args: plan.args,
    cwd: ctx.cwd,
    env: scrubEnv(env, spec.envKeys, plan.envOverrides),
    stdin: plan.stdin,
    signal: ctx.signal,
    timeoutMs: phaseTimeoutMs(env, ctx.readOnly),
    onLog: ctx.onLog
  });
  return { kind: "ran", run, bin };
}

/** Turn a raw CLI run into the provider result shape, preferring `finalText` when the CLI produced one. */
export function toResult(
  ctx: ProviderRunContext,
  run: RunCliResult,
  finalText?: string
): ProviderExecutionResult {
  const ok = run.exitCode === 0 && !run.timedOut && !run.aborted && !run.spawnError;
  let output = finalText !== undefined && finalText.trim() ? finalText : run.stdout;
  if (!ok) {
    const why = run.aborted
      ? "Cancelled."
      : run.timedOut
        ? "Timed out."
        : run.spawnError
          ? `Could not start: ${run.spawnError}`
          : `Exited with code ${run.exitCode}.`;
    const tail = run.stderr.trim() ? `\n\n--- stderr ---\n${run.stderr.slice(-8_000)}` : "";
    output = `${why}${output.trim() ? `\n\n${output}` : ""}${tail}`;
  }
  return {
    ok,
    output: truncateOutput(sanitizeOutput(output)),
    exitCode: run.exitCode,
    provider: ctx.provider,
    model: ctx.model,
    authMode: "subscription"
  };
}
