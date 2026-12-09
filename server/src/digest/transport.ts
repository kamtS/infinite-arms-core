import type { FactoryManifest } from "@infinite-arms/shared";
import { isLoopback } from "../http/loopback.js";

const address = /^[^\s<>@",;]+@[^\s<>@",;]+\.[^\s<>@",;]+$/;
const namedAddress = /^[^<>"\r\n]+<[^\s<>@",;]+@[^\s<>@",;]+\.[^\s<>@",;]+>$/;

export const notConfigured = "Email is not configured. The preview is saved locally.";

export type MailTransport =
  | { type: "off"; detail: string }
  | { type: "memory" }
  | { type: "log" }
  | { type: "resend"; key: string; from: string; to: string[]; replyTo?: string };

function validFrom(value: string | undefined): value is string {
  return !!value && (address.test(value) || namedAddress.test(value));
}

export function selectTransport(manifest: FactoryManifest, host: string, env: NodeJS.ProcessEnv): MailTransport {
  const chosen = env.MAIL_TRANSPORT?.trim();
  const off = { type: "off" as const, detail: notConfigured };
  if (chosen === "memory" || chosen === "log") {
    return isLoopback(host) ? { type: chosen } : off;
  }
  if (chosen && chosen !== "resend") return off;

  const key = env.RESEND_API_KEY?.trim();
  const from = env[manifest.digest.fromEnv]?.trim();
  if (!key || !validFrom(from)) return off;

  const to = (env[manifest.digest.toEnv] ?? "").split(",").map((entry) => entry.trim()).filter(Boolean);
  if (!to.length) return { type: "off", detail: `Add recipients in ${manifest.digest.toEnv}.` };
  if (to.some((entry) => !address.test(entry))) {
    return { type: "off", detail: `Use valid email addresses in ${manifest.digest.toEnv}.` };
  }
  const replyTo = manifest.digest.replyToEnv ? env[manifest.digest.replyToEnv]?.trim() : undefined;
  return { type: "resend", key, from, to, ...(validFrom(replyTo) ? { replyTo } : {}) };
}

export async function sendResend(
  transport: Extract<MailTransport, { type: "resend" }>,
  message: { subject: string; html: string; markdown: string }
): Promise<string> {
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: `Bearer ${transport.key}`, "content-type": "application/json" },
    signal: AbortSignal.timeout(10_000),
    body: JSON.stringify({
      from: transport.from, to: transport.to, subject: message.subject, html: message.html, text: message.markdown,
      ...(transport.replyTo ? { reply_to: transport.replyTo } : {})
    })
  });
  if (!response.ok) throw new Error("Resend rejected the message.");
  const { id } = await response.json() as { id?: string };
  return typeof id === "string" && /^[\da-f]{8}(?:-[\da-f]+)+$/i.test(id) ? `resend:${id}` : "Resend accepted the message.";
}
