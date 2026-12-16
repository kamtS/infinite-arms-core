import {
  buildDefaultManifest,
  parseManifest,
  sanitizeSupportRoute,
  type Card,
  type SupportTicketSubmission
} from "@infinite-arms/shared";
import { describe, expect, it } from "vitest";
import { createSupportRelayHandler } from "../../server/src/support/relay.js";
import {
  detectLowSignal,
  evaluateSupportTicket,
  shouldAutoPlanSupportCard
} from "../../server/src/support/triage.js";

const baseManifest = buildDefaultManifest({
  slug: "demo-app",
  name: "Demo App",
  repo: "example/demo-app",
  checkout: "/tmp/demo-app",
  defaultBranch: "main"
});

function makeCard(overrides: Partial<Card> = {}): Card {
  return {
    id: "card-1",
    productSlug: "demo-app",
    boardId: "global",
    column: "intake",
    priority: "medium",
    kind: "bug",
    title: "Checkout button clipped on mobile viewport",
    body: "The pay button is clipped off the bottom of the screen on mobile checkout.",
    paths: [],
    issue: null,
    route: baseManifest.route,
    planApproval: "none",
    prUrl: null,
    labelSync: "not-applicable",
    latestRunStatus: null,
    latestVerdict: null,
    latestError: null,
    support: {
      source: "widget",
      reportCount: 1,
      impact: "high",
      effort: "small",
      quickWin: true,
      triageStatus: "triaged",
      triageReason: "high impact · small fix — quick win",
      lastReportedAt: "2026-12-16T00:00:00.000Z",
      routes: ["/checkout"]
    },
    createdAt: "2026-12-16T00:00:00.000Z",
    updatedAt: "2026-12-16T00:00:00.000Z",
    ...overrides
  };
}

describe("support manifest & sanitization", () => {
  it("applies safe defaults when support block is omitted", () => {
    expect(baseManifest.support.enabled).toBe(true);
    expect(baseManifest.support.sink).toBe("github-issues");
    expect(baseManifest.support.triage.mode).toBe("group-and-score");
    expect(baseManifest.support.triage.maxAutoPlansPerHour).toBe(3);
    expect(baseManifest.support.widget.branding).toBe("subtle");
  });

  it("validates custom support settings and rejects invalid values", () => {
    const custom = parseManifest({
      ...baseManifest,
      support: {
        enabled: true,
        sink: "builtin",
        sourceLabel: "support:inbox",
        requireIdentity: true,
        triage: {
          mode: "auto-plan-quick-wins",
          minImpactForAutoPlan: "high",
          maxEffortForAutoPlan: "small",
          minReportsForAutoPlan: 2,
          maxAutoPlansPerHour: 5,
          similarityThreshold: 0.5
        },
        widget: {
          trigger: "dropdown",
          position: "top-right",
          branding: "off",
          theme: "host",
          inheritFonts: true,
          label: "Help",
          accentColor: "#1f4d3a"
        }
      }
    });
    expect(custom.support.sink).toBe("builtin");
    expect(custom.support.triage.mode).toBe("auto-plan-quick-wins");
    expect(custom.support.widget.trigger).toBe("dropdown");
    expect(custom.support.widget.theme).toBe("host");
    expect(custom.support.widget.inheritFonts).toBe(true);

    expect(() =>
      parseManifest({ ...baseManifest, support: { ...baseManifest.support, widget: { ...baseManifest.support.widget, theme: "neon" } } })
    ).toThrow(/Invalid widget theme/);

    expect(() =>
      parseManifest({ ...baseManifest, support: { ...baseManifest.support, widget: { ...baseManifest.support.widget, accentColor: "red" } } })
    ).toThrow(/accentColor/);
    expect(() =>
      parseManifest({ ...baseManifest, support: { ...baseManifest.support, sink: "jira" } })
    ).toThrow(/Invalid support sink/);
  });

  it("strips origins, query tokens, and hashes from routes", () => {
    expect(sanitizeSupportRoute("https://app.example.com/checkout/confirm?token=secret#step2")).toBe("/checkout/confirm");
    expect(sanitizeSupportRoute("/settings?api_key=abc")).toBe("/settings");
    expect(sanitizeSupportRoute("//evil.example.com/phish")).toBeNull();
    expect(sanitizeSupportRoute("javascript:alert(1)")).toBeNull();
  });
});

describe("support triage & grouping", () => {
  it("flags honeypot and URL spam and brief low-signal reports", () => {
    expect(
      detectLowSignal({ kind: "bug", title: "Buy cheap pills", currentState: "Lots of text here", honeypot: "bot" })?.status
    ).toBe("spam");
    expect(
      detectLowSignal({
        kind: "bug",
        title: "Links",
        currentState: "https://a.test https://b.test https://c.test https://d.test"
      })?.status
    ).toBe("spam");
    expect(detectLowSignal({ kind: "bug", title: "broken", currentState: "help" })?.status).toBe("needs_info");
  });

  it("scores high-impact small UI fixes as quick wins", () => {
    const ticket: SupportTicketSubmission = {
      kind: "bug",
      title: "Checkout button clipped on mobile",
      currentState: "Users cannot pay because the checkout submit button is clipped on mobile.",
      context: { route: "/checkout?session=secret123" }
    };
    const result = evaluateSupportTicket(ticket, [], baseManifest.support.triage);
    expect(result.matchedCard).toBeNull();
    expect(result.meta.impact).toBe("high");
    expect(result.meta.effort).toBe("trivial");
    expect(result.meta.quickWin).toBe(true);
    expect(result.meta.routes).toEqual(["/checkout"]);
    expect(result.priority).toBe("high");
  });

  it("groups duplicate reports onto an existing Intake card and escalates impact", () => {
    const existing = makeCard({
      title: "Save button label typo on profile page",
      body: "The save button wording has a typo on the profile page.",
      support: {
        source: "widget",
        reportCount: 1,
        impact: "low",
        effort: "trivial",
        quickWin: false,
        triageStatus: "triaged",
        triageReason: "low impact · trivial fix",
        lastReportedAt: "2026-12-16T00:00:00.000Z",
        routes: ["/profile"]
      }
    });
    const duplicate: SupportTicketSubmission = {
      kind: "feature",
      title: "Typo in save button label on profile page",
      currentState: "The save button wording still has a typo on the profile page.",
      context: { route: "/profile" }
    };
    const result = evaluateSupportTicket(duplicate, [existing], baseManifest.support.triage);
    expect(result.matchedCard?.id).toBe(existing.id);
    expect(result.meta.triageStatus).toBe("grouped");
    expect(result.meta.reportCount).toBe(2);
    expect(result.meta.impact).toBe("medium");
    expect(result.meta.quickWin).toBe(true);
  });

  it("enforces tunable auto-plan modes and hourly caps", () => {
    const quickCard = makeCard();
    const bigCard = makeCard({
      support: { ...makeCard().support!, effort: "large", quickWin: false }
    });

    // Default group-and-score never auto-plans
    expect(shouldAutoPlanSupportCard(baseManifest, quickCard, 0)).toBe(false);

    const quickMode = parseManifest({
      ...baseManifest,
      support: { ...baseManifest.support, triage: { ...baseManifest.support.triage, mode: "auto-plan-quick-wins", maxAutoPlansPerHour: 2 } }
    });
    expect(shouldAutoPlanSupportCard(quickMode, quickCard, 0)).toBe(true);
    expect(shouldAutoPlanSupportCard(quickMode, bigCard, 0)).toBe(false);
    // Respects hourly cap
    expect(shouldAutoPlanSupportCard(quickMode, quickCard, 2)).toBe(false);
  });
});

describe("standalone support relay handler", () => {
  it("enforces origin, rate limit, honeypot, and creates sanitized GitHub issues", async () => {
    const posted: Array<{ url: string; body: Record<string, unknown> }> = [];
    const handler = createSupportRelayHandler({
      repo: "example/product",
      githubToken: "test-token",
      allowedOrigins: ["https://app.example.com"],
      rateLimitMax: 2,
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        posted.push({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) });
        return new Response(JSON.stringify({ number: 42, html_url: "https://github.com/example/product/issues/42" }), {
          status: 201,
          headers: { "Content-Type": "application/json" }
        });
      }) as typeof fetch
    });

    // Rejects unknown origin
    const badOrigin = await handler(
      new Request("https://relay.example.com/api/support", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://evil.example.com" },
        body: JSON.stringify({ kind: "bug", title: "Broken form", currentState: "Cannot submit form" })
      })
    );
    expect(badOrigin.status).toBe(403);

    // Silently ignores honeypot without hitting GitHub
    const bot = await handler(
      new Request("https://relay.example.com/api/support", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://app.example.com" },
        body: JSON.stringify({ kind: "bug", title: "Bot spam", currentState: "Bot message body", honeypot: "http://spam" })
      })
    );
    expect(bot.status).toBe(202);
    expect(posted).toHaveLength(0);

    // Valid ticket strips query token from route and posts to GitHub Issues
    const ok = await handler(
      new Request("https://relay.example.com/api/support", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://app.example.com" },
        body: JSON.stringify({
          kind: "bug",
          title: "Checkout button clipped on mobile",
          currentState: "Pay button is hidden behind the bottom bar on mobile.",
          context: { route: "https://app.example.com/checkout?token=do-not-leak", viewport: "390x844 @3x", pointer: "coarse" }
        })
      })
    );
    expect(ok.status).toBe(201);
    expect(posted).toHaveLength(1);
    expect(posted[0]?.url).toBe("https://api.github.com/repos/example/product/issues");
    expect(String(posted[0]?.body.body)).toContain("Route: `/checkout`");
    expect(String(posted[0]?.body.body)).not.toContain("do-not-leak");
    expect(String(posted[0]?.body.body)).toContain("source: support-widget");

    // Rate limit kicks in on 3rd request from same client
    const limited = await handler(
      new Request("https://relay.example.com/api/support", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://app.example.com" },
        body: JSON.stringify({ kind: "bug", title: "Another bug report", currentState: "Something else failed on screen" })
      })
    );
    expect(limited.status).toBe(429);
  });
});
