import {
  SUPPORT_TICKET_KINDS,
  formatSupportIssueBody,
  sanitizeSupportRoute,
  type SupportTicketKind,
  type SupportTicketSubmission
} from "@infinite-arms/shared";
import { detectLowSignal, scoreEffort, scoreImpact } from "./triage.js";

export interface SupportRelayOptions {
  /** Target GitHub repository ("owner/name"). */
  repo: string;
  /** Scoped GitHub token with `issues: write` on the target repo. */
  githubToken: string;
  /** Optional label added to every ticket (only applied if `applyLabels` is true). */
  sourceLabel?: string;
  /** Default false to avoid failing when a label does not exist on the target repo. */
  applyLabels?: boolean;
  /** Restrict browser submissions to these exact origins; POSTs without an Origin header are rejected. Omit to skip origin enforcement. */
  allowedOrigins?: readonly string[];
  /** Maximum tickets per client key per window (default 8 per 15 minutes). */
  rateLimitMax?: number;
  rateLimitWindowMs?: number;
  /** Maximum request body size in bytes (default 32 KiB). */
  maxBodyBytes?: number;
  /** Optional host-app identity resolver (for example reading a session cookie). */
  resolveReporter?: (request: Request) => Promise<SupportTicketSubmission["reporter"]> | SupportTicketSubmission["reporter"];
  /** Optional host-verified client key for anonymous rate limiting. Never return an untrusted forwarding header. */
  resolveClientKey?: (request: Request) => Promise<string | null | undefined> | string | null | undefined;
  /** Require a server-resolved reporter id/name before accepting tickets. Needs `resolveReporter`; client-supplied identity never counts. */
  requireIdentity?: boolean;
  /** Custom fetch implementation for testing. */
  fetchImpl?: typeof fetch;
}

export interface RelayResult {
  ok: true;
  issueNumber: number;
  issueUrl: string;
  status: "created" | "ignored";
}

function jsonResponse(body: unknown, status: number, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders
    }
  });
}

function corsHeaders(origin: string | null, allowedOrigins?: readonly string[]): Record<string, string> {
  if (!origin || !allowedOrigins?.length) return {};
  if (!allowedOrigins.includes(origin)) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Idempotency-Key",
    Vary: "Origin"
  };
}

function parseSubmission(raw: unknown): SupportTicketSubmission | string {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "Send a valid JSON object.";
  const body = raw as Record<string, unknown>;
  const kind = body.kind;
  if (typeof kind !== "string" || !SUPPORT_TICKET_KINDS.includes(kind as SupportTicketKind)) {
    return "Choose bug, feature, or question.";
  }
  const title = typeof body.title === "string" ? body.title.trim() : "";
  if (title.length < 4 || title.length > 160) return "Title must be between 4 and 160 characters.";
  const currentState = typeof body.currentState === "string" ? body.currentState.trim() : "";
  if (currentState.length < 6 || currentState.length > 4000) {
    return "Description must be between 6 and 4000 characters.";
  }
  const expectedOutcome = typeof body.expectedOutcome === "string" ? body.expectedOutcome.trim().slice(0, 2000) : undefined;
  const steps = typeof body.steps === "string" ? body.steps.trim().slice(0, 2000) : undefined;
  const honeypot = typeof body.honeypot === "string" ? body.honeypot : undefined;

  const ctxRaw = body.context && typeof body.context === "object" && !Array.isArray(body.context)
    ? (body.context as Record<string, unknown>)
    : undefined;
  const pointer: "coarse" | "fine" | "unknown" =
    ctxRaw?.pointer === "coarse" || ctxRaw?.pointer === "fine" ? ctxRaw.pointer : "unknown";
  const context = ctxRaw
    ? {
        route: sanitizeSupportRoute(typeof ctxRaw.route === "string" ? ctxRaw.route : null),
        viewport: typeof ctxRaw.viewport === "string" ? ctxRaw.viewport.slice(0, 60) : null,
        pointer,
        platform: typeof ctxRaw.platform === "string" ? ctxRaw.platform.slice(0, 80) : null,
        appVersion: typeof ctxRaw.appVersion === "string" ? ctxRaw.appVersion.slice(0, 48) : null
      }
    : undefined;

  const repRaw = body.reporter && typeof body.reporter === "object" && !Array.isArray(body.reporter)
    ? (body.reporter as Record<string, unknown>)
    : undefined;
  const reporter = repRaw
    ? {
        id: typeof repRaw.id === "string" ? repRaw.id.slice(0, 80) : null,
        name: typeof repRaw.name === "string" ? repRaw.name.slice(0, 80) : null,
        org: typeof repRaw.org === "string" ? repRaw.org.slice(0, 80) : null
      }
    : undefined;

  return { kind: kind as SupportTicketKind, title, currentState, expectedOutcome, steps, context, reporter, honeypot };
}

/**
 * Reusable Fetch-compatible support relay for Next.js App Router, Cloudflare
 * Workers, Deno, Bun, or Node/Express wrappers. Keeps the GitHub token strictly
 * server-side and off the browser.
 */
export function createSupportRelayHandler(options: SupportRelayOptions): (request: Request) => Promise<Response> {
  const rateLimitMax = options.rateLimitMax ?? 8;
  const rateLimitWindowMs = options.rateLimitWindowMs ?? 15 * 60_000;
  const fetchImpl = options.fetchImpl ?? fetch;
  const maxBodyBytes = options.maxBodyBytes ?? 32 * 1024;
  const hits = new Map<string, number[]>();
  let lastSweep = 0;

  function sweep(now: number): void {
    if (now - lastSweep < rateLimitWindowMs) return;
    lastSweep = now;
    const cutoff = now - rateLimitWindowMs;
    for (const [key, stamps] of hits) {
      if (!stamps.some((ts) => ts > cutoff)) hits.delete(key);
    }
  }

  async function readBody(request: Request): Promise<string | null> {
    const declared = Number(request.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > maxBodyBytes) return null;
    if (!request.body) return "";
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBodyBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString("utf8");
  }

  function allowClient(key: string, now: number): boolean {
    sweep(now);
    const cutoff = now - rateLimitWindowMs;
    const recent = (hits.get(key) ?? []).filter((ts) => ts > cutoff);
    if (recent.length >= rateLimitMax) {
      hits.set(key, recent);
      return false;
    }
    recent.push(now);
    hits.set(key, recent);
    return true;
  }

  return async function handleSupportRelay(request: Request): Promise<Response> {
    const origin = request.headers.get("origin");
    const cors = corsHeaders(origin, options.allowedOrigins);

    if (request.method === "OPTIONS") {
      if (options.allowedOrigins?.length && origin && !options.allowedOrigins.includes(origin)) {
        return jsonResponse({ error: "Origin not allowed." }, 403);
      }
      return new Response(null, { status: 204, headers: cors });
    }

    if (request.method !== "POST") {
      return jsonResponse({ error: "Method not allowed." }, 405, cors);
    }

    if (options.allowedOrigins?.length && (!origin || !options.allowedOrigins.includes(origin))) {
      return jsonResponse({ error: "Origin not allowed." }, 403);
    }

    const rawBody = await readBody(request);
    if (rawBody === null) {
      return jsonResponse({ error: "Request body too large." }, 413, cors);
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBody);
    } catch {
      return jsonResponse({ error: "Invalid JSON payload." }, 400, cors);
    }

    const submission = parseSubmission(parsedJson);
    if (typeof submission === "string") {
      return jsonResponse({ error: submission }, 400, cors);
    }

    // Only a host-resolved identity is trusted; the body's reporter is unverified display data.
    const verifiedReporter = options.resolveReporter ? await options.resolveReporter(request) : undefined;
    if (options.requireIdentity && !verifiedReporter?.id && !verifiedReporter?.name) {
      return jsonResponse({ error: "Sign in to submit a support ticket." }, 401, cors);
    }
    const resolvedReporter = options.resolveReporter ? verifiedReporter : submission.reporter;

    const networkKey = options.resolveClientKey ? await options.resolveClientKey(request) : undefined;
    const clientKey = verifiedReporter?.id
      ? `reporter:${verifiedReporter.id}`
      : networkKey?.trim()
        ? `client:${networkKey.trim()}`
        : "anonymous";
    if (!allowClient(clientKey, Date.now())) {
      return jsonResponse({ error: "Too many support requests. Please wait a few minutes and try again." }, 429, cors);
    }

    // Silently accept honeypot triggers so bots do not retry.
    const lowSignal = detectLowSignal(submission);
    if (lowSignal?.status === "spam") {
      const ignored: RelayResult = { ok: true, issueNumber: 0, issueUrl: "", status: "ignored" };
      return jsonResponse(ignored, 202, cors);
    }

    const fullTicket: SupportTicketSubmission = {
      ...submission,
      reporter: resolvedReporter
    };
    const scoringText = `${fullTicket.title}\n${fullTicket.currentState}\n${fullTicket.expectedOutcome ?? ""}`;
    const impact = scoreImpact(scoringText, fullTicket.kind, 1);
    const effort = scoreEffort(scoringText, fullTicket.kind);
    const body = formatSupportIssueBody(fullTicket, {
      impact,
      effort,
      quickWin: false,
      triageStatus: lowSignal ? "needs_info" : "triaged",
      triageReason: "",
      reportCount: 1
    });

    const labels = options.applyLabels
      ? [
          options.sourceLabel ?? "ia:source:support",
          fullTicket.kind === "bug" ? "bug" : fullTicket.kind === "feature" ? "enhancement" : "question"
        ]
      : undefined;

    const ghResponse = await fetchImpl(`https://api.github.com/repos/${options.repo}/issues`, {
      method: "POST",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${options.githubToken}`,
        "Content-Type": "application/json",
        "User-Agent": "infinite-arms-support-relay",
        "X-GitHub-Api-Version": "2022-11-28"
      },
      body: JSON.stringify({
        title: fullTicket.title,
        body,
        ...(labels ? { labels } : {})
      })
    });

    if (!ghResponse.ok) {
      return jsonResponse({ error: "Could not record your ticket right now. Please try again shortly." }, 502, cors);
    }

    const issue = (await ghResponse.json()) as { number: number; html_url: string };
    const result: RelayResult = {
      ok: true,
      issueNumber: issue.number,
      issueUrl: issue.html_url,
      status: "created"
    };
    return jsonResponse(result, 201, cors);
  };
}
