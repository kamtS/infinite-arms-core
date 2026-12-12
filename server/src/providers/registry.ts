import type { ProviderHealth, ProviderId } from "@infinite-arms/shared";
import type { ProviderExecutionResult, ProviderRegistry, ProviderRunContext } from "../contracts.js";
import { runAntigravity } from "./antigravity.js";
import { runApiSlot } from "./api-slot.js";
import { runClaude } from "./claude.js";
import { runCodex } from "./codex.js";
import { runCursor } from "./cursor.js";
import { runDemo } from "./demo.js";
import { discoverProviders, discoverProvidersAsync } from "./discover.js";
import { runTfcode } from "./tfcode.js";
import { blockedResult, type ProviderAdapter } from "./types.js";

const ADAPTERS: Record<ProviderId, ProviderAdapter> = {
  claude: runClaude,
  codex: runCodex,
  tfcode: runTfcode,
  cursor: runCursor,
  antigravity: runAntigravity,
  anthropic: runApiSlot,
  openai: runApiSlot,
  toothfairy: runApiSlot,
  openrouter: runApiSlot,
  demo: runDemo
};

export interface CreateProvidersOptions {
  /** How long a discovery snapshot is reused before re-probing (ms). Default 30s. */
  cacheTtlMs?: number;
}

export function createProviders(
  env: NodeJS.ProcessEnv = process.env,
  options: CreateProvidersOptions = {}
): ProviderRegistry {
  const ttl = options.cacheTtlMs ?? 30_000;
  let cache: { at: number; rows: ProviderHealth[] } | null = null;
  let refreshing = false;

  const discover = (): ProviderHealth[] => {
    const now = Date.now();
    const expired = !cache || now - cache.at > ttl;
    if (!cache) {
      cache = { at: now, rows: discoverProviders(env, { probeVersions: false }) };
    }
    if (expired && !refreshing) {
      refreshing = true;
      void discoverProvidersAsync(env).then((rows) => {
        cache = { at: Date.now(), rows };
      }).catch(() => {
        // Keep the last snapshot if a refresh fails.
      }).finally(() => { refreshing = false; });
    }
    return cache.rows.map((row) => ({ ...row }));
  };

  const getHealth = (id: ProviderId): ProviderHealth => {
    const row = discover().find((r) => r.id === id);
    if (!row) {
      throw new Error(`Unknown provider "${id}"`);
    }
    return row;
  };

  const run = async (ctx: ProviderRunContext): Promise<ProviderExecutionResult> => {
    const adapter = ADAPTERS[ctx.provider];
    if (!adapter) {
      return blockedResult(ctx, `Unknown provider "${ctx.provider}".`, "demo");
    }
    if (ctx.signal.aborted) {
      return blockedResult(ctx, "Run was cancelled before this phase started.", "demo");
    }
    if (!ctx.readOnly && ctx.provider !== "demo") {
      const health = getHealth(ctx.provider);
      if (!health.supportsWrite && health.kind !== "api") {
        return blockedResult(
          ctx,
          `${health.label} cannot run write phases. Route the ${ctx.role} role to a CLI runner that supports edits.`,
          health.authMode
        );
      }
    }
    return adapter(ctx, env);
  };

  return { discover, getHealth, run };
}
