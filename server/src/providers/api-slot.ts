import type { ProviderId } from "@infinite-arms/shared";
import { API_SPECS } from "./discover.js";
import { blockedResult, type ProviderAdapter } from "./types.js";

/**
 * API-key slots. The PoC never spends API money from an automated run: with no
 * key the slot is blocked; with a key it is still blocked with an honest note,
 * because repo work goes through local CLI runners (or Demo mode).
 */
export const runApiSlot: ProviderAdapter = async (ctx, env) => {
  const spec = API_SPECS[ctx.provider as keyof typeof API_SPECS];
  if (!spec) {
    return blockedResult(ctx, `Unknown API slot "${ctx.provider}".`, "api_key");
  }
  const present = Boolean(env[spec.envKey]?.trim());
  if (!present) {
    return blockedResult(ctx, `${spec.label} API key is not set in the environment.`, "api_key");
  }
  if (!ctx.readOnly) {
    return blockedResult(
      ctx,
      "API key is configured, but direct repo editing requires a local CLI runner or sandbox adapter.",
      "api_key"
    );
  }
  return blockedResult(
    ctx,
    "API key detected; PoC executes code tasks through local CLI runners or Demo mode.",
    "api_key"
  );
};

export function isApiSlot(id: ProviderId): boolean {
  return id in API_SPECS;
}
