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
    expect((await handler(post(ticket, { origin: "https://other.test" }))).status).toBe(403);
    const accepted = await handler(post(ticket, { origin: "https://app.test" }));
    expect(accepted.status).toBe(201);
    expect(accepted.headers.get("access-control-allow-origin")).toBe("https://app.test");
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

  it("keys verified reporters independently of the host network key and body display data", async () => {
    const sessions = new WeakMap<Request, string>();
    const fetchImpl = vi.fn<typeof fetch>(makeFetch());
    const handler = createSupportRelayHandler({
      repo: "o/r", githubToken: "t", requireIdentity: true, rateLimitMax: 1, fetchImpl,
      resolveClientKey: () => "shared-network",
      resolveReporter: async (request) => {
        const id = sessions.get(request);
        return id ? { id, name: "Verified reporter", org: null } : undefined;
      }
    });
    const submitAs = (client?: string, displayId = "body-reporter") => {
      const request = post({ ...ticket, reporter: { id: displayId, name: "Display name" } });
      if (client) sessions.set(request, client);
      return handler(request);
    };
    expect((await submitAs()).status).toBe(401);
    expect((await submitAs("verified-a")).status).toBe(201);
    expect((await submitAs("verified-b")).status).toBe(201);
    expect((await submitAs("verified-a", "other-body-reporter")).status).toBe(429);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(String(fetchImpl.mock.calls[0]?.[1]?.body)).toContain("verified-a");
    expect(String(fetchImpl.mock.calls[0]?.[1]?.body)).not.toContain("body-reporter");
  });

  it("rejects oversized bodies before parsing", async () => {
    const handler = createSupportRelayHandler({ repo: "o/r", githubToken: "t", maxBodyBytes: 256, fetchImpl: makeFetch() as never });
    const big = { ...ticket, currentState: "x".repeat(1000) };
    expect((await handler(post(big))).status).toBe(413);
  });

  it("caps streamed UTF-8 bytes regardless of the declared length", async () => {
    const fetchImpl = makeFetch();
    const payload = new TextEncoder().encode(JSON.stringify({ ...ticket, title: "Broken 😊 button" }));
    const split = payload.indexOf(0xf0) + 1;
    const streamRequest = (extraBytes: boolean, cancel: () => void) => {
      let chunk = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (chunk++ === 0) controller.enqueue(payload.slice(0, split));
          else if (chunk === 2) controller.enqueue(payload.slice(split));
          else if (extraBytes) controller.enqueue(Uint8Array.of(32));
          else controller.close();
        },
        cancel
      });
      return new Request("https://relay.test/support", {
        method: "POST", body, duplex: "half", headers: { "content-length": String(payload.length) }
      } as RequestInit);
    };
    const handler = createSupportRelayHandler({
      repo: "o/r", githubToken: "t", maxBodyBytes: payload.length, fetchImpl
    });
    const canceled = vi.fn();
    expect((await handler(streamRequest(true, canceled))).status).toBe(413);
    expect(canceled).toHaveBeenCalledOnce();
    expect((await handler(streamRequest(false, vi.fn()))).status).toBe(201);
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(fetchImpl).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      body: expect.stringContaining("Broken 😊 button")
    }));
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
