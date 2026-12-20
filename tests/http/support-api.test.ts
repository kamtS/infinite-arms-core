import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildDefaultManifest, parseManifest, type ProviderHealth, type Run } from "@infinite-arms/shared";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runDaemonTick } from "../../server/src/boards/daemon.js";
import type { Orchestrator, ProviderRegistry } from "../../server/src/contracts.js";
import { createDigest } from "../../server/src/digest/render.js";
import { createGithub } from "../../server/src/github/gateway.js";
import { createHttp } from "../../server/src/http/app.js";
import { createStore } from "../../server/src/store/db.js";

const manifest = buildDefaultManifest({
  slug: "acme",
  name: "Acme App",
  repo: "example/acme",
  checkout: "/tmp/acme",
  defaultBranch: "main"
});

const demoHealth: ProviderHealth = {
  id: "demo",
  label: "Demo",
  kind: "demo",
  state: "ready",
  detail: "Ready",
  authMode: "demo",
  supportsWrite: true,
  readOnlyEnforced: true
};

const providers: ProviderRegistry = {
  discover: () => [demoHealth],
  getHealth: () => demoHealth,
  run: async (ctx) => ({
    ok: true,
    output: "demo",
    exitCode: 0,
    provider: ctx.provider,
    model: null,
    authMode: "demo"
  })
};

let store: ReturnType<typeof createStore>;
let configsDir: string;
let client: ReturnType<typeof request>;

function fakeOrchestrator(startedPlans: string[] = []): Orchestrator {
  const database = store;
  let seq = 0;
  return {
    startRun: async (cardId, options) => {
      const card = database.getCard(cardId)!;
      if (options?.mode === "plan") startedPlans.push(cardId);
      const run: Run = {
        id: `run-${++seq}`,
        cardId,
        productSlug: card.productSlug,
        mode: options?.mode ?? "plan",
        dryRun: options?.dryRun ?? true,
        status: "planned",
        route: card.route,
        branch: "factory/demo",
        worktree: "/tmp/worktree",
        baseSha: "base",
        headSha: null,
        prUrl: null,
        verdict: null,
        error: null,
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        createdAt: new Date().toISOString()
      };
      database.createRun(run);
      database.updateCard(cardId, { planApproval: "pending", planRunId: run.id, latestRunStatus: "planned" });
      return run;
    },
    cancelRun: () => true,
    getRunArtifacts: () => ({ plan: true, diff: false, verification: false, verdict: false, pr_preview: false }),
    readArtifact: () => "## Plain-English Summary\nQuick fix.",
    subscribe: () => () => {}
  };
}

beforeEach(() => {
  store = createStore(":memory:");
  store.upsertProduct(manifest);
  configsDir = mkdtempSync(join(tmpdir(), "infinite-arms-support-http-"));
  const github = createGithub(store, { mode: "demo" });
  const digest = createDigest(store, { env: {} });
  const app = createHttp({
    store,
    github,
    digest,
    providers,
    orchestrator: fakeOrchestrator(),
    configsDir
  });
  client = request(app);
});

afterEach(() => {
  store.close();
  rmSync(configsDir, { recursive: true, force: true });
});

describe("support HTTP API & widget asset", () => {
  it("updates support settings and returns customized embed & relay snippets", async () => {
    const nextSupport = {
      ...manifest.support,
      triage: { ...manifest.support.triage, mode: "auto-plan-quick-wins" as const, maxAutoPlansPerHour: 4 },
      widget: {
        ...manifest.support.widget,
        trigger: "dropdown" as const,
        theme: "host" as const,
        inheritFonts: true,
        label: "Need help?",
        accentColor: "#2563eb"
      }
    };
    const patch = await client.patch("/api/products/acme/support").send({ support: nextSupport });
    expect(patch.status).toBe(200);
    expect(patch.body.manifest.support.triage.mode).toBe("auto-plan-quick-wins");
    expect(patch.body.manifest.support.widget.label).toBe("Need help?");
    expect(patch.body.manifest.support.widget.theme).toBe("host");

    const snippets = await client.get("/api/products/acme/support/snippets");
    expect(snippets.status).toBe(200);
    expect(snippets.body.snippets.htmlDropdown).toContain("Need help?");
    expect(snippets.body.snippets.htmlDropdown).toContain('data-theme="host"');
    expect(snippets.body.snippets.htmlDropdown).toContain('data-accent="#2563eb"');
    expect(snippets.body.snippets.nextjsRoute).toContain('"example/acme"');
    expect(snippets.body.snippets.cloudflareWorker).toContain("example/acme");
  });

  it("ingests a ticket, replays idempotency keys, and groups similar follow-up reports", async () => {
    const first = await client
      .post("/api/products/acme/support/tickets")
      .set("Idempotency-Key", "ticket-key-1")
      .send({
        kind: "bug",
        title: "Checkout button clipped on mobile",
        currentState: "The checkout pay button is clipped off the bottom of the screen on mobile.",
        context: { route: "/checkout?secret=123", viewport: "390x844 @3x", pointer: "coarse" }
      });
    expect(first.status).toBe(201);
    expect(first.body.grouped).toBe(false);
    expect(first.body.triage.quickWin).toBe(true);
    expect(first.body.card.issue?.number).toBeGreaterThan(100);
    expect(first.body.card.body).not.toContain("secret=123");

    // Replaying exact same idempotency key returns the original response without duplicating
    const replay = await client
      .post("/api/products/acme/support/tickets")
      .set("Idempotency-Key", "ticket-key-1")
      .send({
        kind: "bug",
        title: "Checkout button clipped on mobile",
        currentState: "The checkout pay button is clipped off the bottom of the screen on mobile.",
        context: { route: "/checkout?secret=123", viewport: "390x844 @3x", pointer: "coarse" }
      });
    expect(replay.status).toBe(201);
    expect(replay.body.card.id).toBe(first.body.card.id);

    // Second distinct user reporting the same issue gets grouped onto the existing card
    const second = await client
      .post("/api/products/acme/support/tickets")
      .set("Idempotency-Key", "ticket-key-2")
      .send({
        kind: "bug",
        title: "Mobile checkout pay button is clipped",
        currentState: "Cannot tap the pay button on mobile checkout because it is clipped off screen.",
        context: { route: "/checkout", viewport: "375x667 @2x", pointer: "coarse" }
      });
    expect(second.status).toBe(201);
    expect(second.body.grouped).toBe(true);
    expect(second.body.card.id).toBe(first.body.card.id);
    expect(second.body.triage.reportCount).toBe(2);
    expect(second.body.card.body).toContain("Additional support report (#2)");
  });

  it("serves the standalone Shadow DOM widget cross-origin", async () => {
    const res = await client.get("/widget/support.js");
    expect(res.status).toBe(200);
    expect(res.headers["cross-origin-resource-policy"]).toBe("cross-origin");
    expect(res.text).toContain("infinite-arms-support");
    expect(res.text).toContain("Powered by");
  });

  it("auto-plans only quick-win support tickets in daemon mode and respects hourly cap", async () => {
    const quickManifest = parseManifest({
      ...manifest,
      board: { ...manifest.board, adapter: "builtin", autoPlanIntake: false },
      support: {
        ...manifest.support,
        sink: "builtin",
        triage: {
          ...manifest.support.triage,
          mode: "auto-plan-quick-wins",
          maxAutoPlansPerHour: 1
        }
      }
    });
    store.upsertProduct(quickManifest);

    // 1. Quick-win support card
    const quickRes = await client.post("/api/products/acme/support/tickets").send({
      kind: "bug",
      title: "Login button clipped on mobile",
      currentState: "Users cannot sign in because the login button is clipped on mobile viewports.",
      context: { route: "/login" }
    });
    expect(quickRes.status).toBe(201);

    // 2. Large architectural request (not a quick win)
    const largeRes = await client.post("/api/products/acme/support/tickets").send({
      kind: "feature",
      title: "Add full SAML SSO and multi-tenant database migration",
      currentState: "We need a full SAML SSO integration and multi-tenant database schema migration.",
      context: { route: "/settings" }
    });
    expect(largeRes.status).toBe(201);

    // 3. Another quick-win card that should be held by maxAutoPlansPerHour: 1
    const secondQuick = await client.post("/api/products/acme/support/tickets").send({
      kind: "bug",
      title: "Broken payment link on invoice page",
      currentState: "The invoice payment link returns 404 and blocks checkout.",
      context: { route: "/invoices" }
    });
    expect(secondQuick.status).toBe(201);

    const plannedIds: string[] = [];
    const github = createGithub(store, { mode: "demo" });
    await runDaemonTick({
      manifests: [quickManifest],
      store,
      github,
      orchestrator: fakeOrchestrator(plannedIds)
    });

    // Exactly 1 quick win auto-planned (capped by maxAutoPlansPerHour = 1), large effort skipped.
    expect(plannedIds).toHaveLength(1);
    expect([quickRes.body.card.id, secondQuick.body.card.id]).toContain(plannedIds[0]);
    expect(plannedIds).not.toContain(largeRes.body.card.id);
  });

  it("rate limits intake and ignores a client-chosen reporter id", async () => {
    const send = (n: number) =>
      client.post("/api/products/acme/support/tickets").send({
        kind: "bug",
        title: `Report number ${n}`,
        currentState: "Something is off on this screen.",
        reporter: { id: `spoofed-${n}`, name: "Pat" }
      });
    const first = await send(0);
    expect(first.status).toBe(201);
    expect(JSON.stringify(first.body)).not.toContain("spoofed-0");
    let limited = 0;
    for (let n = 1; n <= 25; n++) if ((await send(n)).status === 429) limited++;
    expect(limited).toBeGreaterThan(0);
  });

  it("does not let a client-supplied reporter satisfy requireIdentity", async () => {
    const strict = { ...manifest.support, requireIdentity: true };
    const patch = await client.patch("/api/products/acme/support").send({ support: strict });
    expect(patch.status).toBe(200);
    const res = await client.post("/api/products/acme/support/tickets").send({
      kind: "bug",
      title: "Needs identity",
      currentState: "Cannot proceed.",
      reporter: { id: "spoofed", name: "Pat" }
    });
    expect(res.status).toBe(401);
  });

  it("uses an async host session resolver for identity-required intake", async () => {
    store.upsertProduct(parseManifest({
      ...manifest,
      support: { ...manifest.support, requireIdentity: true }
    }));
    const app = createHttp({
      store,
      github: createGithub(store, { mode: "demo" }),
      digest: createDigest(store, { env: {} }),
      providers,
      orchestrator: fakeOrchestrator(),
      configsDir,
      trustProxy: 1,
      supportIntake: {
        rateLimitMax: 1,
        resolveReporter: async (req) => {
          if (req.params.slug !== "acme") return undefined;
          const cookie = req.get("cookie");
          if (cookie === "sid=known-session") return { id: "verified-user", name: "Pat", org: null };
          if (cookie === "sid=second-session") return { id: "other-user", name: "Alex", org: null };
          if (cookie === "sid=empty-session") return { id: " ", name: " ", org: "Example" };
          return undefined;
        }
      }
    });
    const submission = {
      kind: "bug",
      title: "Identity required report",
      currentState: "The account page does not load.",
      reporter: { id: "spoofed-user", name: "Someone else" }
    };
    const anonymous = await request(app).post("/api/products/acme/support/tickets").send(submission);
    expect(anonymous.status).toBe(401);

    const verified = await request(app).post("/api/products/acme/support/tickets")
      .set("Cookie", "sid=known-session").send(submission);
    expect(verified.status).toBe(201);
    expect(verified.body.card.body).toContain("verified-user");
    expect(verified.body.card.body).not.toContain("spoofed-user");

    const secondReporter = await request(app).post("/api/products/acme/support/tickets")
      .set("Cookie", "sid=second-session").send(submission);
    expect(secondReporter.status).toBe(201);

    const repeated = await request(app).post("/api/products/acme/support/tickets")
      .set("Cookie", "sid=known-session").set("X-Forwarded-For", "203.0.113.10")
      .send({ ...submission, reporter: { id: "other-body-id" } });
    expect(repeated.status).toBe(429);

    const incomplete = await request(app).post("/api/products/acme/support/tickets")
      .set("Cookie", "sid=empty-session").set("X-Forwarded-For", "203.0.113.11").send(submission);
    expect(incomplete.status).toBe(401);
  });
});

describe("trust proxy", () => {
  it("keys intake rate limits on the forwarded client only when a proxy is trusted", async () => {
    const build = (trustProxy?: number) => {
      const s = createStore(":memory:");
      s.upsertProduct(manifest);
      return request(createHttp({
        store: s,
        github: createGithub(s, { mode: "demo" }),
        digest: createDigest(s, { env: {} }),
        providers,
        orchestrator: fakeOrchestrator(),
        configsDir: mkdtempSync(join(tmpdir(), "infinite-arms-support-proxy-")),
        trustProxy
      }));
    };
    const burst = async (c: ReturnType<typeof request>, forwarded: (n: number) => string) => {
      let limited = 0;
      for (let n = 0; n < 25; n++) {
        const res = await c.post("/api/products/acme/support/tickets")
          .set("X-Forwarded-For", forwarded(n))
          .send({ kind: "bug", title: `Report ${n}`, currentState: "Something is off." });
        if (res.status === 429) limited++;
      }
      return limited;
    };
    // Untrusted: rotating X-Forwarded-For does not dodge the limit.
    expect(await burst(build(), (n) => `203.0.113.${n}`)).toBeGreaterThan(0);
    // Trusted hop: each forwarded client gets its own bucket.
    expect(await burst(build(1), (n) => `203.0.113.${n}`)).toBe(0);
  });
});
