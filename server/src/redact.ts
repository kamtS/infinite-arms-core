import { realpathSync } from "node:fs";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";

const SECRET_PATTERN = /\b(sk-(?:live_|test_|proj-)?|sk_live_|sk_test_|ghp_|gho_|github_pat_|rk_|re_|whsec_)[A-Za-z0-9_-]{8,}/g;

const LIVE_SECRET_ENV_KEYS = [
  "TRELLO_API_KEY",
  "TRELLO_API_TOKEN",
  "ASANA_ACCESS_TOKEN",
  "RESEND_API_KEY",
  "INFINITE_ARMS_API_TOKEN",
  "INFINITE_ARMS_WORKER_TOKEN",
  "INFINITE_ARMS_ENROLMENT_TOKEN",
  "CURSOR_API_KEY",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "TOOTHFAIRY_API_KEY",
  "OPENROUTER_API_KEY"
] as const;

export interface PrivatePathRoots {
  worktree?: string | null;
  checkout?: string | null;
  home?: string | null;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeRoot(raw: string | null | undefined): string[] {
  const trimmed = raw?.trim();
  if (!trimmed) return [];
  const stripTrailing = (p: string) => p.replace(/[\\/]+$/, "");
  const isTrivial = (p: string) => p.length <= 1 || /^[A-Za-z]:$/.test(p);
  const candidates = new Set<string>();
  const add = (p: string) => {
    const clean = stripTrailing(p);
    if (isTrivial(clean)) return;
    candidates.add(clean);
    if (clean.includes("\\")) candidates.add(clean.replaceAll("\\", "/"));
  };
  if (path.isAbsolute(trimmed)) add(trimmed);
  add(path.resolve(trimmed));
  try {
    add(realpathSync(trimmed));
  } catch {
    // Path may not exist yet (e.g. before worktree creation or in synthetic tests).
  }
  return [...candidates];
}

/**
 * Replace private local host paths (worktree, product checkout, user home directory)
 * with neutral placeholders before worker telemetry leaves the machine.
 */
export function redactPrivatePaths(text: string, roots: PrivatePathRoots): string {
  if (!text) return text;
  const entries: Array<{ prefix: string; replacement: string; priority: number }> = [];
  const add = (raw: string | null | undefined, replacement: string, priority: number) => {
    for (const prefix of normalizeRoot(raw)) {
      entries.push({ prefix, replacement, priority });
    }
  };
  add(roots.worktree, "<worktree>", 3);
  add(roots.checkout, "<checkout>", 2);
  add(roots.home, "~", 1);
  if (entries.length === 0) return text;

  // Prefer the longest path prefix first; break ties by specificity (worktree > checkout > home).
  entries.sort((a, b) => b.prefix.length - a.prefix.length || b.priority - a.priority);
  const seen = new Set<string>();
  let out = text;
  for (const { prefix, replacement } of entries) {
    if (seen.has(prefix)) continue;
    seen.add(prefix);
    const re = new RegExp(`${escapeRegExp(prefix)}(?=$|[\\\\/\\s:'"\`)\\]}>,;?!&]|\\.(?=$|[\\s\`'")\\]}>,;]))`, "g");
    out = out.replace(re, replacement);
  }
  return out;
}

/** Replace anything that looks like an API key, GitHub token, or live env credential with `[redacted]`. */
export function redactSecrets(text: string, env: NodeJS.ProcessEnv = process.env): string {
  let out = text.replace(SECRET_PATTERN, "[redacted]");
  for (const key of LIVE_SECRET_ENV_KEYS) {
    const val = env[key]?.trim();
    if (val && val.length >= 6) {
      out = out.replaceAll(val, "[redacted]");
    }
  }
  return out;
}

export function stripAnsi(text: string): string {
  return stripVTControlCharacters(text);
}

/** Strip terminal escapes, then redact secrets. Every log line and returned output goes through this. */
export function sanitizeOutput(text: string, env: NodeJS.ProcessEnv = process.env): string {
  const clean = redactSecrets(stripAnsi(text), env);
  return env === process.env ? clean : redactSecrets(clean);
}
