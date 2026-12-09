import { stripVTControlCharacters } from "node:util";

const SECRET_ENV_VARS = [
  "TRELLO_API_KEY",
  "TRELLO_API_TOKEN",
  "ASANA_ACCESS_TOKEN",
  "RESEND_API_KEY",
  "INFINITE_ARMS_API_TOKEN",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "TOOTHFAIRY_API_KEY",
  "OPENROUTER_API_KEY"
] as const;

export function redactTokens(value: string, env: NodeJS.ProcessEnv = process.env): string {
  let text = stripVTControlCharacters(value).replace(
    /\b(?:sk-(?:live_|test_|proj-)?|sk_live_|sk_test_|ghp_|gho_|github_pat_|rk_|re_|whsec_)[A-Za-z0-9_-]{8,}/g,
    "[redacted]"
  );
  for (const key of SECRET_ENV_VARS) {
    const secret = env[key]?.trim();
    if (secret && secret.length >= 6) {
      text = text.replaceAll(secret, "[redacted]");
    }
  }
  return text;
}

export function cleanEventData(event: string, data: Record<string, unknown>): Record<string, unknown> {
  if (event !== "log" || typeof data.text !== "string") return data;
  return { ...data, text: redactTokens(data.text).slice(0, 8_000) };
}
