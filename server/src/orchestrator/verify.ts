import path from "node:path";
import type { FactoryManifest, VerifyProfile } from "@infinite-arms/shared";
import { MAX_OUTPUT_CHARS, runCli, sanitizeOutput, scrubEnv, truncateOutput } from "../providers/cli.js";
import { insideWorktree } from "./worktree.js";
import { checkCommandAllowed, globMatch, tokenizeCommand } from "./protect.js";

/**
 * Profiles whose `when` globs match a changed path, plus any profile the
 * board names explicitly. Manifest order is preserved.
 */
export function selectVerifyProfiles(
  manifest: FactoryManifest,
  changedPaths: string[],
  boardVerifyIds: string[] = []
): VerifyProfile[] {
  const wanted = new Set(boardVerifyIds);
  return manifest.verify.filter(
    (profile) =>
      wanted.has(profile.id) ||
      (profile.when.length > 0 && changedPaths.some((p) => profile.when.some((glob) => globMatch(glob, p))))
  );
}

export interface VerificationStep {
  profile: string;
  command: string;
  exitCode: number | null;
  status: "passed" | "failed" | "denied" | "skipped" | "simulated";
  output: string;
}

export interface VerificationResult {
  ok: boolean;
  steps: VerificationStep[];
  text: string;
  failure: string | null;
}

export interface RunVerificationInput {
  profiles: VerifyProfile[];
  worktree: string;
  denyCommands: string[];
  signal: AbortSignal;
  onLog?: (stream: "stdout" | "stderr", text: string) => void;
  env?: NodeJS.ProcessEnv;
  /** Check commands against the deny list but do not execute them. */
  simulate?: boolean;
  timeoutMs?: number;
}

const VERIFY_ENV_KEYS = ["NODE_OPTIONS", "npm_config_cache", "XDG_CACHE_HOME", "JAVA_HOME", "PNPM_HOME"] as const;

function render(steps: VerificationStep[], header: string): string {
  const blocks = steps.map((s) => {
    const code = s.exitCode === null ? "" : ` (exit ${s.exitCode})`;
    return `$ ${s.command}    [${s.profile}] ${s.status.toUpperCase()}${code}\n${s.output.trim()}`.trimEnd();
  });
  return truncateOutput(sanitizeOutput([header, "", ...blocks].join("\n\n")), MAX_OUTPUT_CHARS);
}

/**
 * Run each profile's commands in order, without a shell, stopping at the
 * first denied or failing command.
 */
export async function runVerification(input: RunVerificationInput): Promise<VerificationResult> {
  const steps: VerificationStep[] = [];
  const env = scrubEnv(input.env ?? process.env, VERIFY_ENV_KEYS, { CI: "1" });
  const timeoutMs = input.timeoutMs ?? (Number(input.env?.FACTORY_VERIFY_TIMEOUT_MS) || 15 * 60_000);

  if (input.profiles.length === 0) {
    const text = "No verification profile matched this change. Nothing was run.";
    return { ok: true, steps, text, failure: null };
  }

  let failure: string | null = null;
  outer: for (const profile of input.profiles) {
    const cwd = path.resolve(input.worktree, profile.cwd);
    const rel = path.relative(input.worktree, cwd);
    if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {
      failure = `Verify profile "${profile.id}" cwd escapes the worktree.`;
      steps.push({ profile: profile.id, command: `(cd ${profile.cwd})`, exitCode: null, status: "denied", output: failure });
      break;
    }
    for (const command of profile.commands) {
      const check = checkCommandAllowed(command, input.denyCommands);
      if (!check.allowed) {
        failure = `Verification command refused: \`${command}\` — ${check.reason}`;
        steps.push({ profile: profile.id, command, exitCode: null, status: "denied", output: check.reason ?? "" });
        break outer;
      }
      if (input.simulate) {
        steps.push({ profile: profile.id, command, exitCode: 0, status: "simulated", output: "[demo] allowed by guardrails; not executed." });
        input.onLog?.("stdout", `[verify:${profile.id}] ${command} — simulated pass\n`);
        continue;
      }
      if (!insideWorktree(input.worktree, cwd)) {
        failure = `Verify profile "${profile.id}" cwd is missing or resolves outside the worktree.`;
        steps.push({ profile: profile.id, command, exitCode: null, status: "denied", output: failure });
        break outer;
      }
      const [bin, ...args] = tokenizeCommand(command);
      input.onLog?.("stdout", `[verify:${profile.id}] $ ${command}\n`);
      const res = await runCli({
        bin: bin!,
        args,
        cwd,
        env,
        signal: input.signal,
        timeoutMs,
        ...(input.onLog ? { onLog: input.onLog } : {})
      });
      const output = [res.stdout, res.stderr].filter((s) => s.trim()).join("\n--- stderr ---\n");
      const passed = res.exitCode === 0 && !res.timedOut && !res.aborted;
      steps.push({
        profile: profile.id,
        command,
        exitCode: res.exitCode,
        status: passed ? "passed" : "failed",
        output: res.spawnError ? `${res.spawnError}\n${output}` : output
      });
      if (!passed) {
        failure = res.aborted
          ? "Verification cancelled."
          : res.timedOut
            ? `\`${command}\` timed out.`
            : `\`${command}\` exited with code ${res.exitCode}.`;
        break outer;
      }
    }
  }

  const ok = failure === null;
  const header = ok
    ? `Verification ${input.simulate ? "simulated" : "passed"}: ${steps.length} command(s).`
    : `Verification FAILED: ${failure}`;
  return { ok, steps, text: render(steps, header), failure };
}
