import { sanitizeOutput as redactTokens } from "../redact.js";
export { redactTokens };

export function cleanEventData(event: string, data: Record<string, unknown>): Record<string, unknown> {
  if (event !== "log" || typeof data.text !== "string") return data;
  return { ...data, text: redactTokens(data.text).slice(0, 8_000) };
}
