import { accessSync, constants, statSync } from "node:fs";
import path from "node:path";
import { execFile, spawnSync } from "node:child_process";
import type { ProviderHealth, ProviderId } from "@infinite-arms/shared";
import { sanitizeOutput, scrubEnv } from "./cli.js";

export interface CliProviderSpec {
  id: ProviderId;
  label: string;
  binName: string;
  overrideEnv: string;
  /** Extra env keys (beyond the scrubbed base) this CLI needs to authenticate or find config. */
  envKeys: readonly string[];
  supportsWrite: boolean;
  readOnlyEnforced: boolean;
  note: string;
}

export const CLI_SPECS: Record<"claude" | "codex" | "tfcode" | "cursor" | "antigravity", CliProviderSpec> = {
  claude: {
    id: "claude",
    label: "Claude Code",
    binName: "claude",
    overrideEnv: "FACTORY_CLAUDE_BIN",
    envKeys: ["CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME"],
    supportsWrite: true,
    readOnlyEnforced: true,
    note: "read-only phases use --permission-mode plan"
  },
  codex: {
    id: "codex",
    label: "Codex CLI",
    binName: "codex",
    overrideEnv: "FACTORY_CODEX_BIN",
    envKeys: ["CODEX_HOME", "XDG_CONFIG_HOME"],
    supportsWrite: true,
    readOnlyEnforced: true,
    note: "read-only phases use the OS read-only sandbox"
  },
  tfcode: {
    id: "tfcode",
    label: "TFCode",
    binName: "tfcode",
    overrideEnv: "FACTORY_TFCODE_BIN",
    envKeys: [
      "XDG_CONFIG_HOME",
      "XDG_DATA_HOME",
      "XDG_STATE_HOME",
      "XDG_CACHE_HOME",
      "TOOTHFAIRY_API_KEY",
      "TOOTHFAIRY_WORKSPACE_ID",
      "TOOTHFAIRY_REGION"
    ],
    supportsWrite: true,
    // The plan agent is a runtime permission policy, not an OS sandbox.
    readOnlyEnforced: false,
    note: "plan agent is policy-only; the worktree is diff-checked after read-only phases"
  },
  cursor: {
    id: "cursor",
    label: "Cursor Agent",
    binName: "cursor",
    overrideEnv: "FACTORY_CURSOR_BIN",
    envKeys: ["CURSOR_API_KEY", "XDG_CONFIG_HOME"],
    supportsWrite: true,
    readOnlyEnforced: true,
    note: "read-only phases use --mode plan"
  },
  antigravity: {
    id: "antigravity",
    label: "Antigravity",
    binName: "antigravity",
    overrideEnv: "FACTORY_ANTIGRAVITY_BIN",
    envKeys: ["XDG_CONFIG_HOME"],
    supportsWrite: false,
    readOnlyEnforced: false,
    note: "plan mode with terminal sandbox; no builds"
  }
};

export interface ApiSlotSpec {
  id: ProviderId;
  label: string;
  envKey: string;
}

export const API_SPECS: Record<"anthropic" | "openai" | "toothfairy" | "openrouter", ApiSlotSpec> = {
  anthropic: { id: "anthropic", label: "Anthropic", envKey: "ANTHROPIC_API_KEY" },
  openai: { id: "openai", label: "OpenAI", envKey: "OPENAI_API_KEY" },
  toothfairy: { id: "toothfairy", label: "ToothFairyAI", envKey: "TOOTHFAIRY_API_KEY" },
  openrouter: { id: "openrouter", label: "OpenRouter", envKey: "OPENROUTER_API_KEY" }
};

export const DEMO_HEALTH: ProviderHealth = {
  id: "demo",
  label: "Demo",
  kind: "demo",
  state: "ready",
  detail: "Simulated runner · no repo edits",
  authMode: "demo",
  supportsWrite: true,
  readOnlyEnforced: true
};

function isExecutableFile(candidate: string): boolean {
  try {
    accessSync(candidate, constants.X_OK);
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/**
 * Resolve a CLI binary: an explicit override env var wins (must be an
 * absolute or relative path to an executable), otherwise search PATH.
 */
export function resolveBinary(spec: Pick<CliProviderSpec, "binName" | "overrideEnv">, env: NodeJS.ProcessEnv = process.env): string | null {
  const override = env[spec.overrideEnv];
  if (override && override.trim()) {
    const candidate = path.resolve(override.trim());
    return isExecutableFile(candidate) ? candidate : null;
  }
  const searchPath = env.PATH ?? "";
  if (!searchPath) return null;
  for (const dir of searchPath.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, spec.binName);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

function probeVersion(bin: string, spec: CliProviderSpec, env: NodeJS.ProcessEnv): string | null {
  try {
    const res = spawnSync(bin, ["--version"], {
      env: scrubEnv(env, spec.envKeys),
      shell: false,
      timeout: 3_000,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 64 * 1024
    });
    if (res.error || res.status !== 0) return null;
    const firstLine = sanitizeOutput(String(res.stdout ?? ""), env).split("\n").find((l) => l.trim());
    return firstLine ? firstLine.trim().slice(0, 120) : null;
  } catch {
    return null;
  }
}

export interface DiscoverOptions {
  /** Skip the `--version` probe (useful for fast health checks). */
  probeVersions?: boolean;
}

/** Probe installed runners without blocking the server's event loop. */
export async function discoverProvidersAsync(env: NodeJS.ProcessEnv = process.env): Promise<ProviderHealth[]> {
  const rows = discoverProviders(env, { probeVersions: false });
  await Promise.all(Object.values(CLI_SPECS).map(async (spec) => {
    const row = rows.find((candidate) => candidate.id === spec.id);
    if (!row || row.state !== "ready") return;
    const bin = resolveBinary(spec, env);
    if (!bin) return;
    const version = await new Promise<string | null>((resolve) => {
      execFile(bin, ["--version"], {
        env: scrubEnv(env, spec.envKeys), shell: false, timeout: 3_000,
        encoding: "utf8", maxBuffer: 64 * 1024
      }, (error, stdout) => {
        if (error) return resolve(null);
        const firstLine = sanitizeOutput(String(stdout ?? ""), env).split("\n").find((line) => line.trim());
        resolve(firstLine ? firstLine.trim().slice(0, 120) : null);
      });
    });
    if (version) row.detail = row.detail.replace(/^found · /, `${version} · `);
  }));
  return rows;
}

/**
 * Report which runners exist. Never calls a model and never reads a key's
 * value beyond checking it is non-empty.
 */
export function discoverProviders(env: NodeJS.ProcessEnv = process.env, options: DiscoverOptions = {}): ProviderHealth[] {
  const probe = options.probeVersions ?? true;
  const rows: ProviderHealth[] = [];

  for (const spec of Object.values(CLI_SPECS)) {
    const bin = resolveBinary(spec, env);
    if (!bin) {
      const overridden = Boolean(env[spec.overrideEnv]?.trim());
      rows.push({
        id: spec.id,
        label: spec.label,
        kind: "cli",
        state: "missing",
        detail: overridden
          ? `${spec.overrideEnv} does not point at an executable.`
          : `\`${spec.binName}\` not found on PATH (set ${spec.overrideEnv} to override).`,
        authMode: "subscription",
        supportsWrite: spec.supportsWrite,
        readOnlyEnforced: spec.readOnlyEnforced
      });
      continue;
    }
    const version = probe ? probeVersion(bin, spec, env) : null;
    rows.push({
      id: spec.id,
      label: spec.label,
      kind: "cli",
      state: "ready",
      detail: `${version ?? "found"} · ${bin} · ${spec.note}`,
      authMode: "subscription",
      supportsWrite: spec.supportsWrite,
      readOnlyEnforced: spec.readOnlyEnforced
    });
  }

  for (const spec of Object.values(API_SPECS)) {
    const present = Boolean(env[spec.envKey]?.trim());
    rows.push({
      id: spec.id,
      label: `${spec.label} API`,
      kind: "api",
      state: present ? "ready" : "missing",
      detail: present
        ? `${spec.envKey} is set · detection only (execution unavailable)`
        : `${spec.envKey} is not set.`,
      authMode: "api_key",
      supportsWrite: false,
      // An API slot has no tool access to the checkout, so it cannot write.
      readOnlyEnforced: true
    });
  }

  rows.push({ ...DEMO_HEALTH });
  return rows;
}
