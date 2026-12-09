import { CLI_SPECS, resolveBinary } from "./discover.js";
import { blockedResult, type ProviderAdapter } from "./types.js";

/**
 * Antigravity has no supported headless agent mode we can drive safely, so it
 * is detected for the health panel but never executed.
 */
export const runAntigravity: ProviderAdapter = async (ctx, env) => {
  const spec = CLI_SPECS.antigravity;
  const bin = resolveBinary(spec, env);
  if (!bin) {
    return blockedResult(
      ctx,
      `${spec.label} is not installed (\`${spec.binName}\` not found; set ${spec.overrideEnv} to override).`,
      "subscription"
    );
  }
  return blockedResult(
    ctx,
    `${spec.label} is installed, but it has no supported headless ${ctx.readOnly ? "read-only" : "write"} mode yet. Route the ${ctx.role} role to claude, codex, tfcode or cursor.`,
    "subscription"
  );
};
