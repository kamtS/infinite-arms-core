import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CLI_SPECS } from "./discover.js";
import { blockedResult, modelProblem, runLocalCli, toResult, type ProviderAdapter } from "./types.js";

export function codexArgs(readOnly: boolean, model: string | null, outFile: string): string[] {
  // `--approve-for-me` implies the `workspace-write` sandbox; Codex 0.158+ rejects passing both.
  const sandbox = readOnly ? ["--sandbox", "read-only"] : ["--approve-for-me"];
  return [
    "exec",
    ...sandbox,
    "--ephemeral",
    ...(model ? ["-m", model] : []),
    "--output-last-message",
    outFile,
    "-"
  ];
}

export const runCodex: ProviderAdapter = async (ctx, env) => {
  const problem = modelProblem(ctx.model);
  if (problem) return blockedResult(ctx, problem, "subscription");

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "factory-codex-"));
  const outFile = path.join(tmpDir, "last-message.txt");
  try {
    const outcome = await runLocalCli(CLI_SPECS.codex, ctx, env, {
      args: codexArgs(ctx.readOnly, ctx.model, outFile),
      stdin: ctx.prompt
    });
    if (outcome.kind === "blocked") return outcome.result;
    let finalText = "";
    try {
      finalText = await readFile(outFile, "utf8");
    } catch {
      finalText = "";
    }
    // Fall back to stdout only when the last-message file is empty.
    return toResult(ctx, outcome.run, finalText.trim() ? finalText : undefined);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
};
