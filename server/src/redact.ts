import { stripVTControlCharacters } from "node:util";

const SECRET_PATTERN = /\b(sk-(?:live_|test_|proj-)?|sk_live_|sk_test_|ghp_|gho_|github_pat_|rk_|re_|whsec_)[A-Za-z0-9_-]{8,}/g;

const LIVE_SECRET_ENV_KEYS = [
  "TRELLO_API_KEY",
  "TRELLO_API_TOKEN",
  "ASANA_ACCESS_TOKEN",
  "RESEND_API_KEY",
  "INFINITE_ARMS_API_TOKEN",
  "CURSOR_API_KEY",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "TOOTHFAIRY_API_KEY",
  "OPENROUTER_API_KEY"
] as const;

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
