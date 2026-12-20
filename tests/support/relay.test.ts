import { describe, expect, it, vi } from "vitest";
import { createSupportRelayHandler } from "../../server/src/support/relay.js";

const ticket = { kind: "bug", title: "Broken thing", currentState: "It does not work at all" };

function post(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request("https://relay.test/support", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body)
  });
}

function makeFetch() {
  return vi.fn(async () => new Response(JSON.stringify({ number: 1, html_url: "https://github.com/o/r/issues/1" }), { status: 201 }));
}

describe("support relay hardening", () => {
  it("rejects POST without Origin when allowedOrigins is set", async () => {
    const handler = createSupportRelayHandler({ repo: "o/r", githubToken: "t", allowedOrigins: ["https://app.test"], fetchImpl: makeFetch() as never });
    expect((await handler(post(ticket))).status).toBe(403);
    expect((await handler(post(ticket, { origin: "https://app.test" }))).status).toBe(201);
  });

  it("does not let a client-supplied reporter id satisfy requireIdentity", async () => {
    const handler = createSupportRelayHandler({ repo: "o/r", githubToken: "t", requireIdentity: true, fetchImpl: makeFetch() as never });
    const res = await handler(post({ ...ticket, reporter: { id: "spoofed" } }));
    expect(res.status).toBe(401);
  });

  it("ignores client-supplied reporter IDs and forwarding headers for rate limiting", async () => {
    const handler = createSupportRelayHandler({ repo: "o/r", githubToken: "t", rateLimitMax: 2, fetchImpl: makeFetch() as never });
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) {
      const res = await handler(post({ ...ticket, reporter: { id: `rotating-${i}` } }, {
        "cf-connecting-ip": `203.0.113.${i}`,
        "x-forwarded-for": `198.51.100.${i}`
      }));
      statuses.push(res.status);
    }
    expect(statuses).toEqual([201, 201, 429, 429]);
  });

  it("uses a host-verified client key to give separate anonymous clients separate limits", async () => {
    const verifiedClients = new WeakMap<Request, string>();
    const handler = createSupportRelayHandler({
      repo: "o/r", githubToken: "t", rateLimitMax: 1, fetchImpl: makeFetch() as never,
      resolveClientKey: (request) => verifiedClients.get(request)
    });
    const submitAs = (client: string) => {
      const request = post(ticket);
      verifiedClients.set(request, client);
      return handler(request);
    };
    expect((await submitAs("client-a")).status).toBe(201);
    expect((await submitAs("client-b")).status).toBe(201);
    expect((await submitAs("client-a")).status).toBe(429);
  });

  it("rejects oversized bodies before parsing", async () => {
    const handler = createSupportRelayHandler({ repo: "o/r", githubToken: "t", maxBodyBytes: 256, fetchImpl: makeFetch() as never });
    const big = { ...ticket, currentState: "x".repeat(1000) };
    expect((await handler(post(big))).status).toBe(413);
  });

  it("evicts expired rate-limit entries", async () => {
    vi.useFakeTimers();
    try {
      const handler = createSupportRelayHandler({ repo: "o/r", githubToken: "t", rateLimitMax: 1, rateLimitWindowMs: 1000, fetchImpl: makeFetch() as never });
      expect((await handler(post(ticket, { "cf-connecting-ip": "198.51.100.1" }))).status).toBe(201);
      expect((await handler(post(ticket, { "cf-connecting-ip": "198.51.100.1" }))).status).toBe(429);
      vi.advanceTimersByTime(2000);
      expect((await handler(post(ticket, { "cf-connecting-ip": "198.51.100.1" }))).status).toBe(201);
    } finally {
      vi.useRealTimers();
    }
  });
});
