import { createHash } from "node:crypto";
import { Router, type Request } from "express";
import {
  SUPPORT_TICKET_KINDS,
  sanitizeSupportRoute,
  type FactoryManifest,
  type SupportTicketKind,
  type SupportTicketSubmission
} from "@infinite-arms/shared";
import type { FactoryStore, GithubGateway } from "../contracts.js";
import { buildSupportSnippets, ingestSupportTicket } from "../support/index.js";
import { asyncRoute, FactoryHttpError, notFound } from "./errors.js";
import { bodyFields, invalidBody, oneOf, text, validateManifest } from "./validation.js";

function parseSupportSubmission(raw: unknown): SupportTicketSubmission {
  const body = bodyFields(raw, [
    "kind",
    "title",
    "currentState",
    "expectedOutcome",
    "steps",
    "context",
    "reporter",
    "clientRequestId",
    "honeypot"
  ]);
  const kind = oneOf(body.kind, SUPPORT_TICKET_KINDS, "support ticket kind") as SupportTicketKind;
  const title = text(body.title, "title").trim();
  if (title.length > 160) invalidBody("Title must be 160 characters or fewer.");
  const currentState = text(body.currentState, "description").trim();
  if (currentState.length > 4000) invalidBody("Description must be 4000 characters or fewer.");
  const expectedOutcome =
    body.expectedOutcome === undefined
      ? undefined
      : text(body.expectedOutcome, "expected outcome", true).trim().slice(0, 2000);
  const steps =
    body.steps === undefined ? undefined : text(body.steps, "steps", true).trim().slice(0, 2000);
  const honeypot =
    body.honeypot === undefined ? undefined : text(body.honeypot, "honeypot", true).slice(0, 200);

  let context: SupportTicketSubmission["context"];
  if (body.context !== undefined) {
    const ctx = bodyFields(body.context, ["route", "viewport", "pointer", "platform", "appVersion"]);
    const pointer =
      ctx.pointer === "coarse" || ctx.pointer === "fine" || ctx.pointer === "unknown"
        ? ctx.pointer
        : "unknown";
    context = {
      route: typeof ctx.route === "string" ? sanitizeSupportRoute(ctx.route) : null,
      viewport: typeof ctx.viewport === "string" ? ctx.viewport.slice(0, 60) : null,
      pointer,
      platform: typeof ctx.platform === "string" ? ctx.platform.slice(0, 80) : null,
      appVersion: typeof ctx.appVersion === "string" ? ctx.appVersion.slice(0, 48) : null
    };
  }

  let reporter: SupportTicketSubmission["reporter"];
  if (body.reporter !== undefined) {
    const rep = bodyFields(body.reporter, ["id", "name", "org"]);
    reporter = {
      id: typeof rep.id === "string" ? rep.id.slice(0, 80) : null,
      name: typeof rep.name === "string" ? rep.name.slice(0, 80) : null,
      org: typeof rep.org === "string" ? rep.org.slice(0, 80) : null
    };
  }

  return { kind, title, currentState, expectedOutcome, steps, context, reporter, honeypot };
}

export interface SupportIntakeOptions {
  /** Server-side identity for the caller. The body's reporter is never trusted for identity. */
  resolveReporter?: (req: Request) => Promise<SupportTicketSubmission["reporter"]> | SupportTicketSubmission["reporter"];
  rateLimitMax?: number;
  rateLimitWindowMs?: number;
}

/** Per-client sliding window; expired keys are swept so the map stays bounded. */
function createRateLimiter(max: number, windowMs: number) {
  const hits = new Map<string, number[]>();
  let lastSweep = 0;
  return (key: string, now = Date.now()): boolean => {
    const cutoff = now - windowMs;
    if (now - lastSweep >= windowMs) {
      lastSweep = now;
      for (const [k, stamps] of hits) if (!stamps.some((ts) => ts > cutoff)) hits.delete(k);
    }
    const recent = (hits.get(key) ?? []).filter((ts) => ts > cutoff);
    const allowed = recent.length < max;
    if (allowed) recent.push(now);
    hits.set(key, recent);
    return allowed;
  };
}

export function supportRoutes(
  store: FactoryStore,
  github: GithubGateway,
  persist: (manifest: FactoryManifest, expected: FactoryManifest | null) => void,
  allowDemoRoute: boolean,
  options: SupportIntakeOptions = {}
): Router {
  const api = Router();
  const allowClient = createRateLimiter(options.rateLimitMax ?? 20, options.rateLimitWindowMs ?? 15 * 60_000);
  const product = (slug: string) => store.getProduct(slug) ?? notFound("Product");

  api.patch("/products/:slug/support", (req, res) => {
    const { manifest } = product(req.params.slug);
    const body = bodyFields(req.body, ["support"]);
    if (body.support === undefined) invalidBody("Provide a support configuration.");
    const updated = validateManifest({ ...manifest, support: body.support }, allowDemoRoute);
    persist(updated, manifest);
    res.json({ manifest: updated });
  });

  api.get("/products/:slug/support/snippets", (req, res) => {
    const { manifest } = product(req.params.slug);
    res.json(buildSupportSnippets(manifest));
  });

  api.post("/products/:slug/support/tickets", asyncRoute<{ slug: string }>(async (req, res) => {
    const { slug } = req.params;
    const { manifest } = product(slug);
    if (!manifest.support.enabled) {
      throw new FactoryHttpError(409, "support_disabled", "Support intake is disabled for this product.");
    }
    const verified = await options.resolveReporter?.(req);
    if (!allowClient(`${slug}:${verified?.id || req.ip || req.socket.remoteAddress || "unknown"}`)) {
      throw new FactoryHttpError(429, "rate_limited", "Too many support requests. Please wait a few minutes and try again.");
    }
    const parsed = parseSupportSubmission(req.body);
    if (manifest.support.requireIdentity && !verified?.id && !verified?.name) {
      throw new FactoryHttpError(401, "reporter_required", "Reporter identity is required for this product.");
    }
    // The body's reporter is unverified display data: keep name/org, drop the client-chosen id.
    const ticket: SupportTicketSubmission = {
      ...parsed,
      reporter: verified ?? (parsed.reporter ? { ...parsed.reporter, id: null } : undefined)
    };

    const key = req.get("Idempotency-Key");
    if (key) {
      if (!key.trim() || key.length > 255) {
        throw new FactoryHttpError(400, "invalid_idempotency_key", "Provide a valid Idempotency-Key header.");
      }
      const requestHash = createHash("sha256")
        .update(JSON.stringify([slug, ticket]))
        .digest("hex");
      const cached = store.getIdempotency(`support:${key}`);
      if (cached) {
        if (cached.requestHash !== requestHash) {
          throw new FactoryHttpError(409, "idempotency_conflict", "This idempotency key was already used for a different support ticket.");
        }
        res.status(201).type("json").send(cached.responseJson);
        return;
      }
      const result = await ingestSupportTicket(manifest, ticket, { store, github });
      const json = JSON.stringify(result);
      try {
        store.saveIdempotency(`support:${key}`, requestHash, json);
      } catch {
        // Concurrent request stored the same key first.
      }
      res.status(201).type("json").send(json);
      return;
    }

    const result = await ingestSupportTicket(manifest, ticket, { store, github });
    res.status(201).json(result);
  }));

  return api;
}
