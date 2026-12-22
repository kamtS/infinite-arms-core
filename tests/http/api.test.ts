import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildDefaultManifest, type ProviderHealth, type Run } from "@infinite-arms/shared";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadManifests } from "../../server/src/config-loader.js";
import type { Orchestrator, ProviderRegistry } from "../../server/src/contracts.js";
import { createDigest } from "../../server/src/digest/render.js";
import { createGithub } from "../../server/src/github/gateway.js";
import { createHttp } from "../../server/src/http/app.js";
import { resolveBindPolicy } from "../../server/src/http/loopback.js";
import { endAllRunStreams } from "../../server/src/http/runs.js";
import { createOrchestrator } from "../../server/src/orchestrator/run.js";
import { openRuntime } from "../../server/src/runtime.js";
import { createProviders } from "../../server/src/providers/registry.js";
import { createStore } from "../../server/src/store/db.js";

const manifest = buildDefaultManifest({
  slug: "work", name: "Work", repo: "test/work", checkout: "/tmp/work", defaultBranch: "main"
});
const TOKEN = "remote-test-token-0123456789abcdef";
const createBody = { kind: "bug", title: "Broken checkout", body: "Checkout errors on reload." };
const demoHealth: ProviderHealth = {
  id: "demo", label: "Demo", kind: "demo", state: "ready", detail: "Ready",
  authMode: "demo", supportsWrite: true, readOnlyEnforced: true
};
const providers: ProviderRegistry = {
  discover: () => [demoHealth],
  getHealth: () => demoHealth,
  run: async (ctx) => ({ ok: true, output: "demo", exitCode: 0, provider: ctx.provider, model: null, authMode: "demo" })
};

let store: ReturnType<typeof createStore>;
let configsDir: string;
let client: ReturnType<typeof request>;

function fakeOrchestrator(): Orchestrator {
  const database = store;
  let runs = 0;
  return {
    startRun: async (cardId, options) => {
      const card = database.getCard(cardId)!;
      const run: Run = {
        id: runs++ === 0 ? "run" : `run-${runs}`, cardId, productSlug: card.productSlug, mode: options?.mode ?? "full",
        dryRun: options?.dryRun ?? false, status: "planning", route: card.route, branch: "factory/demo",
        worktree: "/tmp/worktree", baseSha: "base", headSha: null, prUrl: null,
        verdict: null, error: null, startedAt: null, finishedAt: null, createdAt: new Date().toISOString()
      };
      database.createRun(run);
      database.appendRunEvent(run.id, "phase", { status: run.status });
      return run;
    },
    cancelRun: (id) => Boolean(database.updateRun(id, { status: "failed", error: "Cancelled." })),
    getRunArtifacts: () => ({ plan: true, diff: false, verification: false, verdict: false, pr_preview: false }),
    readArtifact: (_id, name) => name === "plan" ? "# Plan" : null,
    subscribe: () => () => {}
  };
}

function makeApp(options: Partial<Parameters<typeof createHttp>[0]> = {}) {
  const github = createGithub(store, { mode: "demo" });
  const digest = createDigest(store, { env: {} });
  return createHttp({ store, github, digest, providers, orchestrator: fakeOrchestrator(), configsDir, ...options });
}

beforeEach(() => {
  store = createStore(":memory:");
  store.upsertProduct(manifest);
  configsDir = mkdtempSync(join(tmpdir(), "infinite-arms-http-"));
  client = request(makeApp());
});

afterEach(() => {
  store.close();
  rmSync(configsDir, { recursive: true, force: true });
});

describe("Infinite Arms API", () => {
  it("enrols a scoped worker, records heartbeats, and rejects a revoked token", async () => {
    const remoteClient = request(makeApp({ remote: { token: TOKEN }, workersEnabled: true }));
    const admin = (path: string) => remoteClient.post(path).set("Authorization", `Bearer ${TOKEN}`);
    const capabilities = {
      protocol: 1, providers: [], roles: [], products: [], capacity: { maxConcurrentRuns: 1, activeRuns: 0 }
    };
    await remoteClient.post("/api/workers/enrolments").expect(401);
    const enrolment = await admin("/api/workers/enrolments").send({}).expect(201);
    const enrolled = await remoteClient.post("/api/worker/v1/enrol")
      .send({ token: enrolment.body.token, name: "Mallory", capabilities }).expect(201);
    expect(enrolled.body).toMatchObject({ protocol: 1, workerId: expect.any(String), token: expect.any(String) });
    await remoteClient.post("/api/worker/v1/enrol")
      .send({ token: enrolment.body.token, name: "Replay", capabilities }).expect(401);
    await remoteClient.post("/api/worker/v1/heartbeat")
      .set("Authorization", `Bearer ${TOKEN}`)
      .send({ workerId: enrolled.body.workerId, capabilities }).expect(401);
    await remoteClient.post("/api/worker/v1/heartbeat")
      .set("Authorization", `Bearer ${enrolled.body.token}`)
      .send({ workerId: enrolled.body.workerId, capabilities }).expect(200);
    const listed = await remoteClient.get("/api/workers").set("Authorization", `Bearer ${TOKEN}`).expect(200);
    expect(listed.body.workers[0]).toMatchObject({ name: "Mallory", lastHeartbeatAt: expect.any(String) });
    expect(JSON.stringify(listed.body)).not.toContain(enrolled.body.token);
    await admin(`/api/workers/${enrolled.body.workerId}/revoke`).send({}).expect(204);
    await remoteClient.post("/api/worker/v1/heartbeat")
      .set("Authorization", `Bearer ${enrolled.body.token}`)
      .send({ workerId: enrolled.body.workerId, capabilities }).expect(401);
  });

  const fullWorkerCapabilities = {
    protocol: 1,
    providers: [
      { provider: "claude", ready: true },
      { provider: "codex", ready: true },
      { provider: "tfcode", ready: true }
    ],
    roles: ["planner", "builder", "reviewer"],
    products: [{ slug: "work", checkoutPresent: true }],
    capacity: { maxConcurrentRuns: 1, activeRuns: 0 }
  };

  it("hands one remote run to exactly one of two competing workers", async () => {
    store.upsertProduct({
      ...manifest,
      rules: { ...manifest.rules, denyCommands: ["rm -rf"], protected: [{ glob: ".env*", action: "deny", reason: "Secrets" }] },
      verify: [{ id: "check", when: ["**/*"], cwd: ".", commands: ["npm test"] }]
    });
    const remoteClient = request(makeApp({ remote: { token: TOKEN }, workersEnabled: true }));
    const enrol = async (name: string, capabilities: object = fullWorkerCapabilities) => {
      const enrolment = await remoteClient.post("/api/workers/enrolments")
        .set("Authorization", `Bearer ${TOKEN}`).send({}).expect(201);
      return (await remoteClient.post("/api/worker/v1/enrol")
        .send({ token: enrolment.body.token, name, capabilities }).expect(201)).body;
    };
    const [a, b, partial] = [
      await enrol("a"),
      await enrol("b"),
      await enrol("partial", { ...fullWorkerCapabilities, roles: ["planner"] })
    ];
    store.createCard({
      id: "remote-card", productSlug: "work", boardId: "global", column: "ready", priority: "none",
      kind: "bug", title: "Remote", body: "Fix the checkout", paths: ["src/"], issue: null,
      route: manifest.route, labelSync: "not-applicable"
    });
    store.createRun({
      id: "remote-run", cardId: "remote-card", productSlug: "work", mode: "full", dryRun: true,
      status: "queued", route: manifest.route, branch: "factory/remote", worktree: "", baseSha: "base",
      headSha: null, prUrl: null, verdict: null, error: null, startedAt: null, finishedAt: null,
      createdAt: new Date().toISOString()
    });
    const claim = (worker: { workerId: string; token: string }) => remoteClient.post("/api/worker/v1/claim")
      .set("Authorization", `Bearer ${worker.token}`).send({ workerId: worker.workerId });
    await claim(a).expect(204);
    store.markRunRemote("remote-run");
    await claim(partial).expect(204);
    await claim({ workerId: b.workerId, token: a.token }).expect(403);
    const results = await Promise.all([claim(a), claim(b)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 204]);
    const won = results.find((r) => r.status === 200)!.body;
    expect(won).toMatchObject({
      runId: "remote-run", leaseId: expect.any(String), product: { slug: "work", baseSha: "base" },
      card: { id: "remote-card", kind: "bug", title: "Remote", body: "Fix the checkout", paths: ["src/"] },
      rules: {
        protected: [{ glob: ".env*", action: "deny", reason: "Secrets" }], denyCommands: ["rm -rf"],
        verify: [{ id: "check", when: ["**/*"], cwd: ".", commands: ["npm test"] }]
      }
    });
    expect(JSON.stringify(won)).not.toContain(a.token);
    expect(JSON.stringify(won)).not.toContain(manifest.product.checkout);
  });

  it("accepts leased progress and exactly one fresh result, and rejects stale ones", async () => {
    const remoteClient = request(makeApp({ remote: { token: TOKEN }, workersEnabled: true }));
    const capabilities = fullWorkerCapabilities;
    const enrolment = await remoteClient.post("/api/workers/enrolments").set("Authorization", `Bearer ${TOKEN}`).send({}).expect(201);
    const w = (await remoteClient.post("/api/worker/v1/enrol").send({ token: enrolment.body.token, name: "w", capabilities }).expect(201)).body;
    store.createCard({
      id: "report-card", productSlug: "work", boardId: "global", column: "ready", priority: "none",
      kind: "bug", title: "Report", body: "", paths: [], issue: null, route: manifest.route, labelSync: "not-applicable"
    });
    store.createRun({
      id: "report-run", cardId: "report-card", productSlug: "work", mode: "full", dryRun: true,
      status: "queued", route: manifest.route, branch: "factory/report", worktree: "", baseSha: "base",
      headSha: null, prUrl: null, verdict: null, error: null, startedAt: null, finishedAt: null,
      createdAt: new Date().toISOString()
    });
    store.markRunRemote("report-run");
    const post = (path: string, body: object) => remoteClient.post(`/api/worker/v1/runs/report-run/${path}`)
      .set("Authorization", `Bearer ${w.token}`).send(body);
    const { leaseId } = (await remoteClient.post("/api/worker/v1/claim")
      .set("Authorization", `Bearer ${w.token}`).send({ workerId: w.workerId }).expect(200)).body;
    const secret = ["gh", "p_"].join("") + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
    const event = { role: "builder", stream: "stdout", text: `token ${secret} ok` };
    await post("progress", { leaseId: "other", seq: 1, events: [event] }).expect(409);
    await post("progress", { leaseId, seq: 2, events: [event] }).expect(409).expect((r) => expect(r.body.error.lastSeq).toBe(0));
    await post("progress", { leaseId, seq: 1, events: [event], status: "building" }).expect(200);
    await post("progress", { leaseId, seq: 1, events: [event] }).expect(200).expect((r) => expect(r.body.lastSeq).toBe(1));
    expect(store.getRun("report-run")?.status).toBe("building");
    expect(store.getCard("report-card")?.latestRunStatus).toBe("building");
    const logs = store.listRunEvents("report-run").filter((e) => e.event === "log");
    expect(logs).toHaveLength(1);
    expect(JSON.stringify(logs)).not.toContain(secret);
    const result = { resultId: "r1", leaseId, status: "pr_ready", verdict: "PASS", headSha: "head", baseSha: "base", error: null, changed: ["src/app.ts"] };
    // With default requirePlanApproval=true and no pinned approved plan, pr_ready is rejected.
    await post("result", { ...result, resultId: "r-unapproved" }).expect(409)
      .expect((r) => expect(r.body.code).toBe("plan_approval_required"));
    store.upsertProduct({ ...manifest, rules: { ...manifest.rules, requirePlanApproval: false } });
    await post("result", { ...result, resultId: "r-no-changed", changed: [] }).expect(409)
      .expect((r) => expect(r.body.code).toBe("changed_required"));
    await post("result", { ...result, resultId: "r0", baseSha: "wrong" }).expect(409);
    await post("result", { ...result, leaseId: "other" }).expect(409);
    expect(store.getRun("report-run")?.status).toBe("building");
    await post("result", result).expect(200).expect((r) => expect(r.body.recorded).toBe(true));
    await post("result", result).expect(200).expect((r) => expect(r.body.recorded).toBe(false));
    await post("result", { ...result, resultId: "r2", status: "failed" }).expect(409);
    await post("progress", { leaseId, seq: 2, events: [event] }).expect(409);
    expect(store.getRun("report-run")).toMatchObject({ status: "pr_ready", verdict: "PASS", headSha: "head" });
    expect(store.getCard("report-card")).toMatchObject({ latestRunStatus: "pr_ready", latestVerdict: "PASS", latestError: null });
  });

  it("cancels remote runs at once when unclaimed, and signals the leased worker", async () => {
    const remoteClient = request(makeApp({ remote: { token: TOKEN }, workersEnabled: true }));
    const capabilities = { ...fullWorkerCapabilities, capacity: { maxConcurrentRuns: 2, activeRuns: 0 } };
    const enrolment = await remoteClient.post("/api/workers/enrolments").set("Authorization", `Bearer ${TOKEN}`).send({}).expect(201);
    const w = (await remoteClient.post("/api/worker/v1/enrol").send({ token: enrolment.body.token, name: "w", capabilities }).expect(201)).body;
    for (const id of ["cancel-queued", "cancel-leased", "cancel-expired", "heartbeat-expired"]) store.createCard({
      id: `card-${id}`, productSlug: "work", boardId: "global", column: "ready", priority: "none",
      kind: "bug", title: "Cancel", body: "", paths: [], issue: null, route: manifest.route, labelSync: "not-applicable"
    });
    for (const id of ["cancel-queued", "cancel-leased", "cancel-expired", "heartbeat-expired"]) {
      store.createRun({
        id, cardId: `card-${id}`, productSlug: "work", mode: "full", dryRun: true,
        status: "queued", route: manifest.route, branch: `factory/${id}`, worktree: "", baseSha: "base",
        headSha: null, prUrl: null, verdict: null, error: null, startedAt: null, finishedAt: null,
        createdAt: new Date().toISOString()
      });
    }
    store.markRunRemote("cancel-queued");
    await remoteClient.post("/api/runs/cancel-queued/cancel").set("Authorization", `Bearer ${TOKEN}`).send({}).expect(200);
    expect(store.getRun("cancel-queued")).toMatchObject({ status: "failed", error: "cancelled" });
    expect(store.getCard("card-cancel-queued")).toMatchObject({ latestRunStatus: "failed", latestError: "cancelled" });
    store.markRunRemote("cancel-leased");
    const auth = { Authorization: `Bearer ${w.token}` };
    const { leaseId } = (await remoteClient.post("/api/worker/v1/claim").set(auth).send({ workerId: w.workerId }).expect(200)).body;
    const beat = () => remoteClient.post("/api/worker/v1/heartbeat").set(auth).send({ workerId: w.workerId, capabilities });
    await beat().expect(200).expect((r) => expect(r.body.cancelRunIds).toEqual([]));
    await remoteClient.post("/api/runs/cancel-leased/cancel").set("Authorization", `Bearer ${TOKEN}`).send({}).expect(202);
    await beat().expect(200).expect((r) => expect(r.body.cancelRunIds).toEqual(["cancel-leased"]));
    await remoteClient.post("/api/worker/v1/runs/cancel-leased/progress").set(auth)
      .send({ leaseId, seq: 1, events: [], status: "building" }).expect(200)
      .expect((r) => expect(r.body.cancel).toBe(true));
    expect(store.getRun("cancel-leased")?.status).toBe("queued");
    await remoteClient.post("/api/worker/v1/runs/cancel-leased/result").set(auth)
      .send({ resultId: "late-success", leaseId, status: "pr_ready", verdict: "PASS", baseSha: "base" }).expect(409);
    expect(store.getRun("cancel-leased")?.status).toBe("queued");
    await remoteClient.post("/api/worker/v1/runs/cancel-leased/result").set(auth)
      .send({ resultId: "c1", leaseId, status: "failed", baseSha: "base", error: "cancelled" }).expect(200);
    expect(store.getRun("cancel-leased")).toMatchObject({ status: "failed", error: "cancelled" });
    await remoteClient.post("/api/runs/cancel-leased/cancel").set("Authorization", `Bearer ${TOKEN}`).send({}).expect(409);

    store.markRunRemote("cancel-expired");
    await remoteClient.post("/api/worker/v1/claim").set(auth).send({ workerId: w.workerId }).expect(200);
    store.extendLeases(w.workerId, -1);
    const expiredCancel = await remoteClient.post("/api/runs/cancel-expired/cancel")
      .set("Authorization", `Bearer ${TOKEN}`).send({}).expect(409);
    expect(expiredCancel.body).toMatchObject({ code: "run_not_active" });
    expect(store.getRun("cancel-expired")).toMatchObject({ status: "failed", error: "worker_lost" });
    expect(store.listRunEvents("cancel-expired").at(-1)).toMatchObject({ event: "done", data: { status: "failed", error: "worker_lost" } });

    store.markRunRemote("heartbeat-expired");
    await remoteClient.post("/api/worker/v1/claim").set(auth).send({ workerId: w.workerId }).expect(200);
    store.extendLeases(w.workerId, -1);
    await beat().expect(200).expect((r) => expect(r.body.cancelRunIds).toEqual([]));
    expect(store.getRun("heartbeat-expired")).toMatchObject({ status: "failed", error: "worker_lost" });
  });

  it("runs a full remote plan, approval, build and review cycle with redacted artifacts and plan hash checks", async () => {
    const runtime = openRuntime({ root: configsDir, demo: true, env: { FACTORY_FAST_DEMO: "1" } });
    try {
      const guardedManifest = {
        ...manifest,
        rules: { ...manifest.rules, protected: [{ glob: ".env*", action: "deny" as const, reason: "Secrets" }] }
      };
      runtime.store.upsertProduct(guardedManifest);
      const api = request(createHttp({ ...runtime, remote: { token: TOKEN }, workersEnabled: true, serveUi: false }));
      const adminAuth = { Authorization: `Bearer ${TOKEN}` };

      const enrolment = await api.post("/api/workers/enrolments").set(adminAuth).send({}).expect(201);
      const workerCaps = {
        protocol: 1,
        providers: [{ provider: "demo", ready: true }],
        roles: ["planner", "builder", "reviewer"],
        products: [{ slug: "work", checkoutPresent: true }],
        capacity: { maxConcurrentRuns: 1, activeRuns: 0 }
      };
      const worker = (await api.post("/api/worker/v1/enrol")
        .send({ token: enrolment.body.token, name: "worker-a", capabilities: workerCaps }).expect(201)).body;
      const workerAuth = { Authorization: `Bearer ${worker.token}` };

      const card = (await api.post("/api/products/work/cards").set(adminAuth)
        .set("Idempotency-Key", "remote-cycle").send(createBody).expect(201)).body.card;

      // Building remotely without an approved plan is blocked before a worker can claim it.
      const unapprovedBuild = await api.post(`/api/cards/${card.id}/runs`).set(adminAuth)
        .send({ mode: "build", remote: true, baseSha: "base-1" }).expect(201);
      expect(unapprovedBuild.body.run).toMatchObject({ status: "blocked" });
      await api.post("/api/worker/v1/claim").set(workerAuth).send({ workerId: worker.workerId }).expect(204);

      // 1. Remote plan run.
      const queuedPlan = await api.post(`/api/cards/${card.id}/runs`).set(adminAuth)
        .send({ mode: "plan", remote: true, baseSha: "base-1" }).expect(202);
      const planRunId = queuedPlan.body.run.id as string;
      const planClaim = (await api.post("/api/worker/v1/claim").set(workerAuth)
        .send({ workerId: worker.workerId }).expect(200)).body;
      expect(planClaim).toMatchObject({
        runId: planRunId,
        mode: "plan",
        product: { slug: "work", baseRef: "main", baseSha: "base-1" },
        approvedPlan: null
      });

      // Control endpoint checks lease and cancellation state.
      await api.get(`/api/worker/v1/runs/${planRunId}/control`).set(workerAuth)
        .query({ leaseId: "wrong-lease" }).expect(409);
      await api.get(`/api/worker/v1/runs/${planRunId}/control`).set(workerAuth)
        .query({ leaseId: planClaim.leaseId }).expect(200)
        .expect(({ body }) => expect(body).toMatchObject({ protocol: 1, cancel: false, leaseExpiresAt: expect.any(String) }));

      // Cannot report planned before uploading a plan artifact.
      await api.post(`/api/worker/v1/runs/${planRunId}/result`).set(workerAuth).send({
        resultId: "plan-no-artifact", leaseId: planClaim.leaseId, status: "planned", verdict: null, headSha: null, baseSha: "base-1", error: null
      }).expect(409).expect(({ body }) => expect(body.code).toBe("plan_required"));

      // Reject wrong lease or unknown artifact name on upload.
      await api.post(`/api/worker/v1/runs/${planRunId}/artifacts/plan`).set(workerAuth)
        .send({ leaseId: "wrong-lease", content: "Plan" }).expect(409);
      await api.post(`/api/worker/v1/runs/${planRunId}/artifacts/unknown`).set(workerAuth)
        .send({ leaseId: planClaim.leaseId, content: "Plan" }).expect(400);

      // Seeded secrets in uploaded artifacts are redacted before saving.
      const secret = ["gh", "p_"].join("") + "z9Y8x7W6v5U4t3S2r1Q0p9O8n7M6l5K4j3I2";
      const planMarkdown = `## Plain-English Summary\n\nFix checkout reload.\n\nSize: S\n\nNote: ${secret}\n`;
      await api.post(`/api/worker/v1/runs/${planRunId}/artifacts/plan`).set(workerAuth)
        .send({ leaseId: planClaim.leaseId, content: planMarkdown }).expect(200)
        .expect(({ body }) => expect(body).toMatchObject({ protocol: 1, name: "plan", cancel: false }));

      const storedPlan = await api.get(`/api/runs/${planRunId}/artifacts/plan`).set(adminAuth).expect(200);
      expect(storedPlan.text).toContain("Fix checkout reload.");
      expect(storedPlan.text).toContain("[redacted]");
      expect(storedPlan.text).not.toContain(secret);

      await api.post(`/api/worker/v1/runs/${planRunId}/result`).set(workerAuth).send({
        resultId: "plan-done", leaseId: planClaim.leaseId, status: "planned", verdict: null, headSha: null, baseSha: "base-1", error: null
      }).expect(200).expect(({ body }) => expect(body.recorded).toBe(true));

      expect(runtime.store.getCard(card.id)).toMatchObject({ planApproval: "pending", planRunId });

      // 2. Human approves the remote plan via the normal board API.
      await api.patch(`/api/cards/${card.id}`).set(adminAuth)
        .send({ planApproval: "approved", planRunId }).expect(200)
        .expect(({ body }) => expect(body.card).toMatchObject({ planApproval: "approved", planRunId }));

      // 3. Remote build + verify + review run.
      const queuedBuild = await api.post(`/api/cards/${card.id}/runs`).set(adminAuth)
        .send({ mode: "build", remote: true, baseSha: "base-1" }).expect(202);
      const buildRunId = queuedBuild.body.run.id as string;
      // Approval is spent when queued.
      expect(runtime.store.getCard(card.id)?.planApproval).toBe("pending");

      const buildClaim = (await api.post("/api/worker/v1/claim").set(workerAuth)
        .send({ workerId: worker.workerId }).expect(200)).body;
      expect(buildClaim).toMatchObject({
        runId: buildRunId,
        mode: "build",
        approvedPlan: {
          runId: planRunId,
          sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
          content: storedPlan.text
        }
      });

      await api.post(`/api/worker/v1/runs/${buildRunId}/artifacts/diff`).set(workerAuth)
        .send({ leaseId: buildClaim.leaseId, content: "# Diff\n- src/checkout.ts" }).expect(200);
      await api.post(`/api/worker/v1/runs/${buildRunId}/artifacts/verification`).set(workerAuth)
        .send({ leaseId: buildClaim.leaseId, content: `npm test ok ${secret}` }).expect(200);

      const baseResult = {
        resultId: "build-bad",
        leaseId: buildClaim.leaseId,
        status: "pr_ready",
        verdict: "PASS",
        headSha: "head-1",
        baseSha: "base-1",
        error: null,
        approvedPlanSha256: buildClaim.approvedPlan.sha256,
        changed: ["src/checkout.ts"]
      };
      // Reject pr_ready before a PASS verdict artifact is uploaded, or with bad headSha/changed/verdict/hash.
      await api.post(`/api/worker/v1/runs/${buildRunId}/result`).set(workerAuth)
        .send(baseResult).expect(409).expect(({ body }) => expect(body.code).toBe("review_required"));
      await api.post(`/api/worker/v1/runs/${buildRunId}/artifacts/verdict`).set(workerAuth)
        .send({ leaseId: buildClaim.leaseId, content: "VERDICT: PASS" }).expect(200);

      const verifyArtifact = await api.get(`/api/runs/${buildRunId}/artifacts/verification`).set(adminAuth).expect(200);
      expect(verifyArtifact.text).not.toContain(secret);
      expect(verifyArtifact.text).toContain("[redacted]");

      await api.post(`/api/worker/v1/runs/${buildRunId}/result`).set(workerAuth)
        .send({ ...baseResult, verdict: "FAIL" }).expect(409).expect(({ body }) => expect(body.code).toBe("review_required"));
      await api.post(`/api/worker/v1/runs/${buildRunId}/result`).set(workerAuth)
        .send({ ...baseResult, headSha: "base-1" }).expect(409).expect(({ body }) => expect(body.code).toBe("invalid_result"));
      await api.post(`/api/worker/v1/runs/${buildRunId}/result`).set(workerAuth)
        .send({ ...baseResult, changed: undefined }).expect(409).expect(({ body }) => expect(body.code).toBe("changed_required"));
      await api.post(`/api/worker/v1/runs/${buildRunId}/result`).set(workerAuth)
        .send({ ...baseResult, changed: [".env.local"] }).expect(409).expect(({ body }) => expect(body.code).toBe("protected_path"));
      await api.post(`/api/worker/v1/runs/${buildRunId}/result`).set(workerAuth)
        .send({ ...baseResult, approvedPlanSha256: "0".repeat(64) }).expect(409).expect(({ body }) => expect(body.code).toBe("stale_result"));
      await api.post(`/api/worker/v1/runs/${buildRunId}/result`).set(workerAuth)
        .send({ ...baseResult, approvedPlanSha256: null }).expect(409).expect(({ body }) => expect(body.code).toBe("stale_result"));

      // Accept valid build result and keep replay idempotent.
      await api.post(`/api/worker/v1/runs/${buildRunId}/result`).set(workerAuth)
        .send({ ...baseResult, resultId: "build-done" }).expect(200)
        .expect(({ body }) => expect(body.recorded).toBe(true));
      await api.post(`/api/worker/v1/runs/${buildRunId}/result`).set(workerAuth)
        .send({ ...baseResult, resultId: "build-done" }).expect(200)
        .expect(({ body }) => expect(body.recorded).toBe(false));

      expect(runtime.store.getRun(buildRunId)).toMatchObject({ status: "pr_ready", verdict: "PASS", headSha: "head-1" });
      expect(runtime.store.getCard(card.id)).toMatchObject({
        latestRunStatus: "pr_ready", latestVerdict: "PASS", planApproval: "none", planRunId: null
      });
      expect(runtime.store.listActivity("work", "1970-01-01T00:00:00Z")).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: "run_finished", cardId: card.id, runStatus: "planned" }),
          expect.objectContaining({ kind: "run_finished", cardId: card.id, runStatus: "pr_ready", verdict: "PASS" })
        ])
      );
    } finally {
      runtime.store.close();
    }
  });

  it("blocks a remote build at claim time if the approved plan artifact was modified on disk", async () => {
    const runtime = openRuntime({ root: configsDir, demo: true, env: { FACTORY_FAST_DEMO: "1" } });
    try {
      runtime.store.upsertProduct(manifest);
      const api = request(createHttp({ ...runtime, remote: { token: TOKEN }, workersEnabled: true, serveUi: false }));
      const adminAuth = { Authorization: `Bearer ${TOKEN}` };

      const enrolment = await api.post("/api/workers/enrolments").set(adminAuth).send({}).expect(201);
      const worker = (await api.post("/api/worker/v1/enrol").send({
        token: enrolment.body.token, name: "worker-tamper",
        capabilities: {
          protocol: 1, providers: [{ provider: "demo", ready: true }],
          roles: ["planner", "builder", "reviewer"],
          products: [{ slug: "work", checkoutPresent: true }],
          capacity: { maxConcurrentRuns: 1, activeRuns: 0 }
        }
      }).expect(201)).body;
      const workerAuth = { Authorization: `Bearer ${worker.token}` };

      const card = (await api.post("/api/products/work/cards").set(adminAuth)
        .set("Idempotency-Key", "remote-tamper").send(createBody).expect(201)).body.card;
      const planRun = (await api.post(`/api/cards/${card.id}/runs`).set(adminAuth)
        .send({ mode: "plan", remote: true }).expect(202)).body.run;
      const planClaim = (await api.post("/api/worker/v1/claim").set(workerAuth)
        .send({ workerId: worker.workerId }).expect(200)).body;
      await api.post(`/api/worker/v1/runs/${planRun.id}/artifacts/plan`).set(workerAuth)
        .send({ leaseId: planClaim.leaseId, content: "## Plain-English Summary\n\nSafe plan.\n\nSize: S\n" }).expect(200);
      await api.post(`/api/worker/v1/runs/${planRun.id}/result`).set(workerAuth).send({
        resultId: "p1", leaseId: planClaim.leaseId, status: "planned", verdict: null, headSha: null, baseSha: "abc123", error: null
      }).expect(200);
      await api.patch(`/api/cards/${card.id}`).set(adminAuth)
        .send({ planApproval: "approved", planRunId: planRun.id }).expect(200);

      const buildRun = (await api.post(`/api/cards/${card.id}/runs`).set(adminAuth)
        .send({ mode: "build", remote: true }).expect(202)).body.run;
      // Tamper with the plan artifact on disk before the worker claims the build.
      writeFileSync(join(runtime.orchestrator.runsDir, planRun.id, "plan.md"), "Tampered plan");

      await api.post("/api/worker/v1/claim").set(workerAuth).send({ workerId: worker.workerId }).expect(204);
      expect(runtime.store.getRun(buildRun.id)).toMatchObject({ status: "blocked" });
      expect(runtime.store.getCard(card.id)).toMatchObject({ planApproval: "none", planRunId: null });
    } finally {
      runtime.store.close();
    }
  });

  it("blocks remote plans and builds on scope drift, approval withdrawal, and oversized plans", async () => {
    const runtime = openRuntime({ root: configsDir, demo: true, env: { FACTORY_FAST_DEMO: "1" } });
    try {
      runtime.store.upsertProduct(manifest);
      const api = request(createHttp({ ...runtime, remote: { token: TOKEN }, workersEnabled: true, serveUi: false }));
      const adminAuth = { Authorization: `Bearer ${TOKEN}` };

      const enrolment = await api.post("/api/workers/enrolments").set(adminAuth).send({}).expect(201);
      const worker = (await api.post("/api/worker/v1/enrol").send({
        token: enrolment.body.token, name: "worker-guard",
        capabilities: {
          protocol: 1, providers: [{ provider: "demo", ready: true }],
          roles: ["planner", "builder", "reviewer"],
          products: [{ slug: "work", checkoutPresent: true }],
          capacity: { maxConcurrentRuns: 2, activeRuns: 0 }
        }
      }).expect(201)).body;
      const workerAuth = { Authorization: `Bearer ${worker.token}` };

      const card = (await api.post("/api/products/work/cards").set(adminAuth)
        .set("Idempotency-Key", "remote-guard").send(createBody).expect(201)).body.card;

      // Reject malformed baseSha or baseSha on a local run.
      await api.post(`/api/cards/${card.id}/runs`).set(adminAuth)
        .send({ mode: "plan", remote: true, baseSha: "--upload-pack=evil" }).expect(400);
      await api.post(`/api/cards/${card.id}/runs`).set(adminAuth)
        .send({ mode: "plan", baseSha: "abc123" }).expect(400);

      // Default mode ("full") with requirePlanApproval=true only grants planning phase and rejects unapproved pr_ready.
      const fullRun = (await api.post(`/api/cards/${card.id}/runs`).set(adminAuth)
        .send({ remote: true, baseSha: "base-1" }).expect(202)).body.run;
      const fullClaim = (await api.post("/api/worker/v1/claim").set(workerAuth)
        .send({ workerId: worker.workerId }).expect(200)).body;
      expect(fullClaim.phases).toEqual(["planning"]);
      await api.post(`/api/worker/v1/runs/${fullRun.id}/artifacts/verdict`).set(workerAuth)
        .send({ leaseId: fullClaim.leaseId, content: "VERDICT: PASS" }).expect(200);
      await api.post(`/api/worker/v1/runs/${fullRun.id}/result`).set(workerAuth).send({
        resultId: "full-unapproved", leaseId: fullClaim.leaseId, status: "pr_ready", verdict: "PASS",
        headSha: "head-1", baseSha: "base-1", error: null, changed: ["src/a.ts"]
      }).expect(409).expect(({ body }) => expect(body.code).toBe("plan_approval_required"));

      // Mutating card scope mid-plan rejects binding the stale plan.
      await api.post(`/api/worker/v1/runs/${fullRun.id}/artifacts/plan`).set(workerAuth)
        .send({ leaseId: fullClaim.leaseId, content: "## Plain-English Summary\n\nOld scope.\n\nSize: S\n" }).expect(200);
      await api.patch(`/api/cards/${card.id}`).set(adminAuth)
        .send({ title: "Completely different scope" }).expect(200);
      await api.post(`/api/worker/v1/runs/${fullRun.id}/result`).set(workerAuth).send({
        resultId: "stale-scope", leaseId: fullClaim.leaseId, status: "planned", verdict: null,
        headSha: null, baseSha: "base-1", error: null
      }).expect(409).expect(({ body }) => expect(body.code).toBe("scope_changed"));
      await api.post(`/api/worker/v1/runs/${fullRun.id}/result`).set(workerAuth).send({
        resultId: "cancel-stale", leaseId: fullClaim.leaseId, status: "blocked", verdict: null,
        headSha: null, baseSha: "base-1", error: "Scope changed"
      }).expect(200);
      expect(runtime.store.getRun(fullRun.id)?.planDigest).toBeNull();

      // Oversized remote plan (Size: L) is recorded as blocked with a preserved digest for splitting or size exception.
      const largeRun = (await api.post(`/api/cards/${card.id}/runs`).set(adminAuth)
        .send({ mode: "plan", remote: true, baseSha: "base-1" }).expect(202)).body.run;
      const largeClaim = (await api.post("/api/worker/v1/claim").set(workerAuth)
        .send({ workerId: worker.workerId }).expect(200)).body;
      await api.post(`/api/worker/v1/runs/${largeRun.id}/artifacts/plan`).set(workerAuth)
        .send({ leaseId: largeClaim.leaseId, content: "## Plain-English Summary\n\nToo large.\n\nSize: L\n" }).expect(200);
      await api.post(`/api/worker/v1/runs/${largeRun.id}/result`).set(workerAuth).send({
        resultId: "large-plan", leaseId: largeClaim.leaseId, status: "planned", verdict: null,
        headSha: null, baseSha: "base-1", error: null
      }).expect(200).expect(({ body }) => expect(body).toMatchObject({ recorded: true, status: "blocked" }));
      expect(runtime.store.getRun(largeRun.id)).toMatchObject({ status: "blocked", planDigest: expect.any(String) });
      expect(runtime.store.getCard(card.id)).toMatchObject({ planApproval: "none", planRunId: null });

      // Withdrawing approval before claim blocks the queued remote build.
      const smallRun = (await api.post(`/api/cards/${card.id}/runs`).set(adminAuth)
        .send({ mode: "plan", remote: true, baseSha: "base-1" }).expect(202)).body.run;
      const smallClaim = (await api.post("/api/worker/v1/claim").set(workerAuth)
        .send({ workerId: worker.workerId }).expect(200)).body;
      await api.post(`/api/worker/v1/runs/${smallRun.id}/artifacts/plan`).set(workerAuth)
        .send({ leaseId: smallClaim.leaseId, content: "## Plain-English Summary\n\nSmall.\n\nSize: S\n" }).expect(200);
      await api.post(`/api/worker/v1/runs/${smallRun.id}/result`).set(workerAuth).send({
        resultId: "small-plan", leaseId: smallClaim.leaseId, status: "planned", verdict: null,
        headSha: null, baseSha: "base-1", error: null
      }).expect(200);
      await api.patch(`/api/cards/${card.id}`).set(adminAuth)
        .send({ planApproval: "approved", planRunId: smallRun.id }).expect(200);
      const buildRun = (await api.post(`/api/cards/${card.id}/runs`).set(adminAuth)
        .send({ mode: "build", remote: true, baseSha: "base-1" }).expect(202)).body.run;
      await api.patch(`/api/cards/${card.id}`).set(adminAuth).send({ planApproval: "none" }).expect(200);
      await api.post("/api/worker/v1/claim").set(workerAuth).send({ workerId: worker.workerId }).expect(204);
      expect(runtime.store.getRun(buildRun.id)).toMatchObject({ status: "blocked" });
    } finally {
      runtime.store.close();
    }
  });

  it("enforces branchPushed rules on remote publishPr runs and creates Draft PRs idempotently", async () => {
    const draftPrCalls: Array<{ branch: string; title: string; body: string }> = [];
    let failFirstDraftPr = true;
    const github = {
      ...createGithub(store, { mode: "live" }),
      createDraftPr: async (_manifest: typeof manifest, input: { branch: string; title: string; body: string }) => {
        draftPrCalls.push(input);
        if (failFirstDraftPr) {
          failFirstDraftPr = false;
          throw new Error("GitHub temporarily unavailable");
        }
        return { prUrl: `https://github.com/acme-org/work/pull/77`, created: draftPrCalls.length === 2 };
      }
    };
    const localManifest = { ...manifest, rules: { ...manifest.rules, requirePlanApproval: false } };
    store.upsertProduct(localManifest);
    const orchestrator = createOrchestrator({
      store,
      github,
      providers: createProviders({}),
      runsDir: join(configsDir, "runs-publish"),
      mode: "live"
    });
    const remoteClient = request(createHttp({
      store, github, digest: createDigest(store, { env: {} }), providers: createProviders({}), orchestrator,
      configsDir, serveUi: false, remote: { token: TOKEN }, workersEnabled: true
    }));
    const adminAuth = { Authorization: `Bearer ${TOKEN}` };

    const enrolment = await remoteClient.post("/api/workers/enrolments").set(adminAuth).send({}).expect(201);
    const worker = (await remoteClient.post("/api/worker/v1/enrol").send({
      token: enrolment.body.token, name: "worker-pub", capabilities: fullWorkerCapabilities
    }).expect(201)).body;
    const workerAuth = { Authorization: `Bearer ${worker.token}` };

    // 1. Dry-run refuses unexpected branchPushed: true.
    const dryCard = (await remoteClient.post("/api/products/work/cards").set(adminAuth)
      .set("Idempotency-Key", "dry-pub-card")
      .send({ title: "Dry build", body: "Test dry run", kind: "feature", paths: ["src/a.ts"] }).expect(201)).body.card;
    const dryRun = (await remoteClient.post(`/api/cards/${dryCard.id}/runs`).set(adminAuth)
      .send({ mode: "build", remote: true, dryRun: true, publishPr: true, baseSha: "base-dry" }).expect(202)).body.run;
    const dryClaim = (await remoteClient.post("/api/worker/v1/claim").set(workerAuth)
      .send({ workerId: worker.workerId }).expect(200)).body;
    expect(dryClaim).toMatchObject({ dryRun: true, publishPr: true, product: { slug: "work", repo: "test/work" } });
    await remoteClient.post(`/api/worker/v1/runs/${dryRun.id}/artifacts/verdict`).set(workerAuth)
      .send({ leaseId: dryClaim.leaseId, content: "VERDICT: PASS\n" }).expect(200);
    await remoteClient.post(`/api/worker/v1/runs/${dryRun.id}/result`).set(workerAuth).send({
      resultId: "dry-bad", leaseId: dryClaim.leaseId, status: "pr_ready", verdict: "PASS",
      headSha: "head-dry", baseSha: "base-dry", changed: ["src/a.ts"], branchPushed: true
    }).expect(409).expect(({ body }) => expect(body.code).toBe("unexpected_branch_push"));
    await remoteClient.post(`/api/worker/v1/runs/${dryRun.id}/result`).set(workerAuth).send({
      resultId: "dry-ok", leaseId: dryClaim.leaseId, status: "pr_ready", verdict: "PASS",
      headSha: "head-dry", baseSha: "base-dry", changed: ["src/a.ts"], branchPushed: false
    }).expect(200).expect(({ body }) => expect(body).toEqual({ protocol: 1, recorded: true, status: "pr_ready" }));
    expect(draftPrCalls).toHaveLength(0);
    expect(store.getCard(dryCard.id)?.column).toBe("in_review");

    // 2. Live publishPr requires branchPushed: true, tolerates transient GitHub failure, and retries Draft PR idempotently.
    const liveCard = (await remoteClient.post("/api/products/work/cards").set(adminAuth)
      .set("Idempotency-Key", "live-pub-card")
      .send({ title: "Live publish", body: "Ship it", kind: "bug", paths: ["src/b.ts"] }).expect(201)).body.card;
    store.updateCard(liveCard.id, {
      issue: { number: 88, url: "https://github.com/acme-org/work/issues/88", state: "open", labels: [], updatedAt: new Date().toISOString() }
    });
    const liveRun = (await remoteClient.post(`/api/cards/${liveCard.id}/runs`).set(adminAuth)
      .send({ mode: "build", remote: true, dryRun: false, publishPr: true, baseSha: "base-live" }).expect(202)).body.run;
    const liveClaim = (await remoteClient.post("/api/worker/v1/claim").set(workerAuth)
      .send({ workerId: worker.workerId }).expect(200)).body;
    expect(liveClaim).toMatchObject({ dryRun: false, publishPr: true, product: { slug: "work", repo: "test/work" } });
    await remoteClient.post(`/api/worker/v1/runs/${liveRun.id}/artifacts/verdict`).set(workerAuth)
      .send({ leaseId: liveClaim.leaseId, content: "VERDICT: PASS\n" }).expect(200);
    await remoteClient.post(`/api/worker/v1/runs/${liveRun.id}/artifacts/pr_preview`).set(workerAuth)
      .send({ leaseId: liveClaim.leaseId, content: "# PR preview\n\n---\n\n## Summary\nFix live bug.\n" }).expect(200);

    await remoteClient.post(`/api/worker/v1/runs/${liveRun.id}/result`).set(workerAuth).send({
      resultId: "live-missing-push", leaseId: liveClaim.leaseId, status: "pr_ready", verdict: "PASS",
      headSha: "head-live", baseSha: "base-live", changed: ["src/b.ts"], branchPushed: false
    }).expect(409).expect(({ body }) => expect(body.code).toBe("branch_push_required"));

    // First attempt accepts pr_ready even when GitHub PR creation transiently fails.
    await remoteClient.post(`/api/worker/v1/runs/${liveRun.id}/result`).set(workerAuth).send({
      resultId: "live-ok", leaseId: liveClaim.leaseId, status: "pr_ready", verdict: "PASS",
      headSha: "head-live", baseSha: "base-live", changed: ["src/b.ts"], branchPushed: true
    }).expect(200).expect(({ body }) => expect(body).toEqual({ protocol: 1, recorded: true, status: "pr_ready" }));
    expect(draftPrCalls).toHaveLength(1);
    expect(draftPrCalls[0]?.body).toContain("Refs #88");
    expect(store.getRun(liveRun.id)).toMatchObject({ status: "pr_ready", branchPushed: true, prUrl: null });
    expect(store.getCard(liveCard.id)).toMatchObject({ column: "in_review", prUrl: null });

    // Idempotent retry with the same resultId completes Draft PR creation and stores prUrl.
    await remoteClient.post(`/api/worker/v1/runs/${liveRun.id}/result`).set(workerAuth).send({
      resultId: "live-ok", leaseId: liveClaim.leaseId, status: "pr_ready", verdict: "PASS",
      headSha: "head-live", baseSha: "base-live", changed: ["src/b.ts"], branchPushed: true
    }).expect(200).expect(({ body }) => expect(body).toEqual({
      protocol: 1, recorded: false, status: "pr_ready", prUrl: "https://github.com/acme-org/work/pull/77"
    }));
    expect(draftPrCalls).toHaveLength(2);
    expect(store.getRun(liveRun.id)?.prUrl).toBe("https://github.com/acme-org/work/pull/77");
    expect(store.getCard(liveCard.id)?.prUrl).toBe("https://github.com/acme-org/work/pull/77");

    // Once prUrl is recorded, another replay does not call GitHub again.
    await remoteClient.post(`/api/worker/v1/runs/${liveRun.id}/result`).set(workerAuth).send({
      resultId: "live-ok", leaseId: liveClaim.leaseId, status: "pr_ready", verdict: "PASS",
      headSha: "head-live", baseSha: "base-live", changed: ["src/b.ts"], branchPushed: true
    }).expect(200).expect(({ body }) => expect(body).toEqual({
      protocol: 1, recorded: false, status: "pr_ready", prUrl: "https://github.com/acme-org/work/pull/77"
    }));
    expect(draftPrCalls).toHaveLength(2);
  });

  it("surfaces cancellation through the worker control endpoint until the lease ends", async () => {
    const remoteClient = request(makeApp({ remote: { token: TOKEN }, workersEnabled: true }));
    const enrolment = await remoteClient.post("/api/workers/enrolments").set("Authorization", `Bearer ${TOKEN}`).send({}).expect(201);
    const w = (await remoteClient.post("/api/worker/v1/enrol").send({
      token: enrolment.body.token, name: "w-ctl", capabilities: fullWorkerCapabilities
    }).expect(201)).body;
    store.createCard({
      id: "ctl-card", productSlug: "work", boardId: "global", column: "ready", priority: "none",
      kind: "bug", title: "Control", body: "", paths: [], issue: null, route: manifest.route, labelSync: "not-applicable"
    });
    store.createRun({
      id: "ctl-run", cardId: "ctl-card", productSlug: "work", mode: "full", dryRun: true,
      status: "queued", route: manifest.route, branch: "factory/ctl", worktree: "", baseSha: "base",
      headSha: null, prUrl: null, verdict: null, error: null, startedAt: null, finishedAt: null,
      createdAt: new Date().toISOString()
    });
    store.markRunRemote("ctl-run");
    const auth = { Authorization: `Bearer ${w.token}` };
    const { leaseId } = (await remoteClient.post("/api/worker/v1/claim").set(auth).send({ workerId: w.workerId }).expect(200)).body;
    await remoteClient.get("/api/worker/v1/runs/ctl-run/control").set(auth).query({ leaseId }).expect(200)
      .expect(({ body }) => expect(body).toMatchObject({ protocol: 1, cancel: false }));
    await remoteClient.post("/api/runs/ctl-run/cancel").set("Authorization", `Bearer ${TOKEN}`).send({}).expect(202);
    await remoteClient.get("/api/worker/v1/runs/ctl-run/control").set(auth).query({ leaseId }).expect(200)
      .expect(({ body }) => expect(body).toMatchObject({ protocol: 1, cancel: true }));
    store.extendLeases(w.workerId, -1);
    await remoteClient.get("/api/worker/v1/runs/ctl-run/control").set(auth).query({ leaseId }).expect(409);
  });

  it("accepts remote run requests only when workers are enabled", async () => {
    store.createCard({
      id: "card-remote", productSlug: "work", boardId: "global", column: "ready", priority: "none",
      kind: "bug", title: "Remote", body: "", paths: [], issue: null, route: manifest.route, labelSync: "not-applicable"
    });
    const off = await client.post("/api/cards/card-remote/runs").send({ remote: true }).expect(409);
    expect(off.body).toMatchObject({ code: "workers_disabled" });
    await client.post("/api/cards/card-remote/runs").send({ remote: "yes" }).expect(400);
    await request(makeApp({ workersEnabled: true })).post("/api/cards/card-remote/runs").send({ remote: true }).expect(201);
  });

  it("keeps worker endpoints disabled by default", async () => {
    await client.post("/api/workers/enrolments").send({}).expect(404);
    await client.post("/api/worker/v1/enrol").send({}).expect(404);
    const providersOff = await client.get("/api/providers").expect(200);
    expect(providersOff.body.workersEnabled).toBe(false);
    const providersOn = await request(makeApp({ workersEnabled: true })).get("/api/providers").expect(200);
    expect(providersOn.body.workersEnabled).toBe(true);
  });

  it("reports worker status, active runs, and per-run lease observability", async () => {
    const remoteClient = request(makeApp({ remote: { token: TOKEN }, workersEnabled: true }));
    const adminAuth = { Authorization: `Bearer ${TOKEN}` };

    store.createCard({
      id: "obs-card", productSlug: "work", boardId: "global", column: "ready", priority: "none",
      kind: "bug", title: "Observe remote run", body: "", paths: [], issue: null,
      route: manifest.route, labelSync: "not-applicable"
    });
    // Local runs keep their existing shape with no remote/worker fields.
    store.createRun({
      id: "local-obs", cardId: "obs-card", productSlug: "work", mode: "plan", dryRun: true,
      status: "planned", route: manifest.route, branch: "factory/local", worktree: "/tmp/wt", baseSha: "base",
      headSha: null, prUrl: null, verdict: null, error: null, startedAt: null, finishedAt: new Date().toISOString(),
      createdAt: new Date(Date.now() - 2_000).toISOString()
    });
    const localDetail = await remoteClient.get("/api/runs/local-obs").set(adminAuth).expect(200);
    expect(localDetail.body.run.remote).toBeUndefined();
    expect(localDetail.body.run.worker).toBeUndefined();

    // Queue a remote run while no worker is online -> unclaimed with waitReason: no_worker.
    store.createRun({
      id: "remote-obs", cardId: "obs-card", productSlug: "work", mode: "full", dryRun: true,
      status: "queued", route: manifest.route, branch: "factory/obs", worktree: "", baseSha: "base",
      headSha: null, prUrl: null, verdict: null, error: null, startedAt: null, finishedAt: null,
      createdAt: new Date().toISOString()
    });
    store.markRunRemote("remote-obs");
    const waitingNoWorker = await remoteClient.get("/api/runs/remote-obs").set(adminAuth).expect(200);
    expect(waitingNoWorker.body.run).toMatchObject({
      remote: true,
      worker: {
        workerId: null,
        workerName: null,
        leaseState: "unclaimed",
        leaseExpiresAt: null,
        lastHeartbeatAgeSeconds: null,
        waitReason: "no_worker"
      }
    });

    // Enrol a worker: before its first heartbeat it is listed as stale.
    const enrolment = await remoteClient.post("/api/workers/enrolments").set(adminAuth).send({}).expect(201);
    const worker = (await remoteClient.post("/api/worker/v1/enrol").send({
      token: enrolment.body.token, name: "worker-alpha", capabilities: fullWorkerCapabilities
    }).expect(201)).body;
    const workerAuth = { Authorization: `Bearer ${worker.token}` };

    const beforeHeartbeat = await remoteClient.get("/api/workers").set(adminAuth).expect(200);
    expect(beforeHeartbeat.body.workers[0]).toMatchObject({
      id: worker.workerId,
      name: "worker-alpha",
      status: "stale",
      lastHeartbeatAgeSeconds: null,
      capacity: { maxConcurrentRuns: 1, activeRuns: 0 },
      activeRuns: []
    });

    // After a heartbeat, worker is online and waitReason clears on the queued run.
    await remoteClient.post("/api/worker/v1/heartbeat").set(workerAuth)
      .send({ workerId: worker.workerId, capabilities: fullWorkerCapabilities }).expect(200);
    const readyWait = await remoteClient.get("/api/runs/remote-obs").set(adminAuth).expect(200);
    expect(readyWait.body.run.worker).toMatchObject({ leaseState: "unclaimed", waitReason: null });

    // Once claimed, worker listing shows capacity/activeRuns and run detail shows leased state.
    const claim = (await remoteClient.post("/api/worker/v1/claim").set(workerAuth)
      .send({ workerId: worker.workerId }).expect(200)).body;

    // A second queued run while the only eligible online worker is busy reports waitReason: workers_busy.
    store.createCard({
      id: "obs-card-2", productSlug: "work", boardId: "global", column: "ready", priority: "none",
      kind: "bug", title: "Queued behind busy worker", body: "", paths: [], issue: null,
      route: manifest.route, labelSync: "not-applicable"
    });
    store.createRun({
      id: "remote-obs-busy", cardId: "obs-card-2", productSlug: "work", mode: "plan", dryRun: true,
      status: "queued", route: manifest.route, branch: "factory/obs-busy", worktree: "", baseSha: "base",
      headSha: null, prUrl: null, verdict: null, error: null, startedAt: null, finishedAt: null,
      createdAt: new Date().toISOString()
    });
    store.markRunRemote("remote-obs-busy");
    const busyWait = await remoteClient.get("/api/runs/remote-obs-busy").set(adminAuth).expect(200);
    expect(busyWait.body.run.worker).toMatchObject({ leaseState: "unclaimed", waitReason: "workers_busy" });

    // Cancelling the unclaimed run transitions leaseState to finished with no assigned worker.
    await remoteClient.post("/api/runs/remote-obs-busy/cancel").set(adminAuth).send({}).expect(200);
    const cancelledUnclaimed = await remoteClient.get("/api/runs/remote-obs-busy").set(adminAuth).expect(200);
    expect(cancelledUnclaimed.body.run.worker).toMatchObject({
      workerId: null, workerName: null, leaseState: "finished", waitReason: null
    });

    const onlineWorkers = await remoteClient.get("/api/workers").set(adminAuth).expect(200);
    expect(onlineWorkers.body.workers[0]).toMatchObject({
      id: worker.workerId,
      status: "online",
      lastHeartbeatAgeSeconds: expect.any(Number),
      capacity: { maxConcurrentRuns: 1, activeRuns: 1 },
      activeRuns: [{ id: "remote-obs", cardId: "obs-card", productSlug: "work", status: "queued", leaseExpiresAt: claim.leaseExpiresAt }]
    });
    const leasedRun = await remoteClient.get("/api/runs/remote-obs").set(adminAuth).expect(200);
    expect(leasedRun.body.run).toMatchObject({
      remote: true,
      worker: {
        workerId: worker.workerId,
        workerName: "worker-alpha",
        leaseState: "leased",
        leaseExpiresAt: claim.leaseExpiresAt,
        lastHeartbeatAgeSeconds: expect.any(Number),
        waitReason: null
      }
    });
    const cardDetail = await remoteClient.get("/api/cards/obs-card").set(adminAuth).expect(200);
    expect(cardDetail.body.runs[0]).toMatchObject({
      id: "remote-obs",
      remote: true,
      worker: { workerName: "worker-alpha", leaseState: "leased" }
    });

    // Cancel request flips leaseState to cancelling until the worker or lease ends it.
    await remoteClient.post("/api/runs/remote-obs/cancel").set(adminAuth).send({}).expect(202);
    const cancellingRun = await remoteClient.get("/api/runs/remote-obs").set(adminAuth).expect(200);
    expect(cancellingRun.body.run.worker).toMatchObject({ leaseState: "cancelling" });

    // Revoking the worker marks the worker revoked and the interrupted run lost.
    await remoteClient.post(`/api/workers/${worker.workerId}/revoke`).set(adminAuth).send({}).expect(204);
    const revokedWorkers = await remoteClient.get("/api/workers").set(adminAuth).expect(200);
    expect(revokedWorkers.body.workers[0]).toMatchObject({
      id: worker.workerId,
      status: "revoked",
      capacity: { maxConcurrentRuns: 1, activeRuns: 0 },
      activeRuns: []
    });
    const lostRun = await remoteClient.get("/api/runs/remote-obs").set(adminAuth).expect(200);
    expect(lostRun.body.run).toMatchObject({
      status: "failed",
      error: "worker_lost",
      remote: true,
      worker: { workerId: worker.workerId, workerName: "worker-alpha", leaseState: "lost", waitReason: null }
    });

    // A remote run completed normally reports leaseState: finished with its worker name.
    const enrol2 = await remoteClient.post("/api/workers/enrolments").set(adminAuth).send({}).expect(201);
    const worker2 = (await remoteClient.post("/api/worker/v1/enrol").send({
      token: enrol2.body.token, name: "worker-beta", capabilities: fullWorkerCapabilities
    }).expect(201)).body;
    const worker2Auth = { Authorization: `Bearer ${worker2.token}` };
    store.createRun({
      id: "remote-obs-done", cardId: "obs-card-2", productSlug: "work", mode: "plan", dryRun: true,
      status: "queued", route: manifest.route, branch: "factory/obs-done", worktree: "", baseSha: "base",
      headSha: null, prUrl: null, verdict: null, error: null, startedAt: null, finishedAt: null,
      createdAt: new Date().toISOString()
    });
    store.markRunRemote("remote-obs-done");
    const doneClaim = (await remoteClient.post("/api/worker/v1/claim").set(worker2Auth)
      .send({ workerId: worker2.workerId }).expect(200)).body;
    await remoteClient.post("/api/worker/v1/runs/remote-obs-done/result").set(worker2Auth).send({
      resultId: "obs-done-res", leaseId: doneClaim.leaseId, status: "planned",
      verdict: null, headSha: null, baseSha: "base", error: null
    }).expect(200);
    const finishedRun = await remoteClient.get("/api/runs/remote-obs-done").set(adminAuth).expect(200);
    expect(finishedRun.body.run.worker).toMatchObject({
      workerId: worker2.workerId, workerName: "worker-beta", leaseState: "finished", waitReason: null
    });
  });

  it("rate-limits worker enrolment, per-worker claims, and failed worker authentication", async () => {
    const limitedClient = request(makeApp({
      remote: { token: TOKEN },
      workersEnabled: true,
      workerRateLimits: { enrolMax: 2, enrolWindowMs: 60_000, claimMax: 2, claimWindowMs: 60_000, authFailMax: 2, authFailWindowMs: 60_000 }
    }));
    const adminAuth = { Authorization: `Bearer ${TOKEN}` };

    const enrolOne = async (name: string) => {
      const e = await limitedClient.post("/api/workers/enrolments").set(adminAuth).send({}).expect(201);
      return (await limitedClient.post("/api/worker/v1/enrol").send({
        token: e.body.token, name, capabilities: fullWorkerCapabilities
      }).expect(201)).body as { workerId: string; token: string };
    };

    const w1 = await enrolOne("worker-1");
    const w2 = await enrolOne("worker-2");

    // Third enrolment from the same IP within the window is rate-limited with Retry-After.
    const e3 = await limitedClient.post("/api/workers/enrolments").set(adminAuth).send({}).expect(201);
    const blockedEnrol = await limitedClient.post("/api/worker/v1/enrol").send({
      token: e3.body.token, name: "worker-3", capabilities: fullWorkerCapabilities
    }).expect(429);
    expect(blockedEnrol.body).toMatchObject({ code: "rate_limited" });
    expect(Number(blockedEnrol.headers["retry-after"])).toBeGreaterThanOrEqual(1);

    // Per-worker claim rate limit: worker-1 hits 429 on 3rd claim, while worker-2 still succeeds.
    await limitedClient.post("/api/worker/v1/claim").set("Authorization", `Bearer ${w1.token}`).send({ workerId: w1.workerId }).expect(204);
    await limitedClient.post("/api/worker/v1/claim").set("Authorization", `Bearer ${w1.token}`).send({ workerId: w1.workerId }).expect(204);
    const blockedClaim = await limitedClient.post("/api/worker/v1/claim")
      .set("Authorization", `Bearer ${w1.token}`).send({ workerId: w1.workerId }).expect(429);
    expect(blockedClaim.body).toMatchObject({ code: "rate_limited" });
    expect(Number(blockedClaim.headers["retry-after"])).toBeGreaterThanOrEqual(1);
    await limitedClient.post("/api/worker/v1/claim").set("Authorization", `Bearer ${w2.token}`).send({ workerId: w2.workerId }).expect(204);

    // Failed auth rate limit: two bad bearer attempts trigger 429 on the next request from the same IP.
    await limitedClient.post("/api/worker/v1/heartbeat").set("Authorization", "Bearer bad-token-1")
      .send({ workerId: w1.workerId, capabilities: fullWorkerCapabilities }).expect(401);
    await limitedClient.post("/api/worker/v1/heartbeat").set("Authorization", "Bearer bad-token-2")
      .send({ workerId: w1.workerId, capabilities: fullWorkerCapabilities }).expect(401);
    const blockedAuth = await limitedClient.post("/api/worker/v1/heartbeat")
      .set("Authorization", `Bearer ${w2.token}`)
      .send({ workerId: w2.workerId, capabilities: fullWorkerCapabilities }).expect(429);
    expect(blockedAuth.body).toMatchObject({ code: "rate_limited" });
    expect(Number(blockedAuth.headers["retry-after"])).toBeGreaterThanOrEqual(1);

    // Invalid enrolment tokens also count toward the failed-auth rate limit.
    const enrolFailClient = request(makeApp({
      remote: { token: TOKEN },
      workersEnabled: true,
      workerRateLimits: { enrolMax: 10, enrolWindowMs: 60_000, authFailMax: 2, authFailWindowMs: 60_000 }
    }));
    await enrolFailClient.post("/api/worker/v1/enrol").send({
      token: "bogus-1", name: "attacker", capabilities: fullWorkerCapabilities
    }).expect(401);
    await enrolFailClient.post("/api/worker/v1/enrol").send({
      token: "bogus-2", name: "attacker", capabilities: fullWorkerCapabilities
    }).expect(401);
    const blockedAfterEnrolFails = await enrolFailClient.post("/api/worker/v1/enrol").send({
      token: "bogus-3", name: "attacker", capabilities: fullWorkerCapabilities
    }).expect(429);
    expect(blockedAfterEnrolFails.body).toMatchObject({ code: "rate_limited" });
    expect(Number(blockedAfterEnrolFails.headers["retry-after"])).toBeGreaterThanOrEqual(1);
  });

  it("serves health and run events while a delayed version probe refreshes once", async () => {
    const bin = join(configsDir, "slow-claude");
    const started = join(configsDir, "probe-started");
    const finished = join(configsDir, "probe-finished");
    writeFileSync(bin, `#!/usr/bin/env node
require("node:fs").appendFileSync(${JSON.stringify(started)}, "x");
setTimeout(() => {
  require("node:fs").writeFileSync(${JSON.stringify(finished)}, "finished");
  console.log("9.9.9");
}, 1200);
`);
    chmodSync(bin, 0o755);
    const absent = join(configsDir, "absent");
    const liveProviders = createProviders({
      PATH: process.env.PATH ?? "", FACTORY_CLAUDE_BIN: bin,
      FACTORY_CODEX_BIN: absent, FACTORY_TFCODE_BIN: absent,
      FACTORY_CURSOR_BIN: absent, FACTORY_ANTIGRAVITY_BIN: absent
    });
    const liveClient = request(makeApp({ providers: liveProviders }));
    const initial = await liveClient.get("/api/providers").expect(200);
    expect(initial.body.providers.find((row: ProviderHealth) => row.id === "claude").detail).toContain("found");
    await liveClient.get("/api/providers").expect(200);
    for (let i = 0; i < 100 && !existsSync(started); i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(existsSync(started)).toBe(true);
    expect(readFileSync(started, "utf8")).toBe("x");

    await liveClient.get("/api/health").expect(200, { ok: true, mode: "demo" });
    const card = await liveClient.post("/api/products/work/cards").set("Idempotency-Key", "probe-run")
      .send(createBody).expect(201);
    await liveClient.post(`/api/cards/${card.body.card.id}/runs`).expect(201);
    store.updateRun("run", { status: "planned" });
    store.appendRunEvent("run", "done", { status: "planned" });
    const events = await liveClient.get("/api/runs/run/events").expect(200);
    expect(events.text).toContain("event: done");
    expect(existsSync(finished)).toBe(false);
    await new Promise<void>((resolve) => setTimeout(resolve, 1300));
    const refreshed = await liveClient.get("/api/providers").expect(200);
    expect(refreshed.body.providers.find((row: ProviderHealth) => row.id === "claude").detail).toContain("9.9.9");
    expect(readFileSync(started, "utf8")).toBe("x");
  });

  it("accepts loopback Hosts and rejects a non-loopback Host or origin", async () => {
    for (const host of ["127.0.0.1:4317", "localhost", "[::1]:4317"]) {
      await client.get("/api/health").set("Host", host).expect(200, { ok: true, mode: "demo" });
    }
    await client.get("/api/health").set("Host", "evil.test").expect(403).expect(({ body }) => {
      expect(body).toMatchObject({ code: "loopback_only", status: 403 });
    });
    await client.post("/api/products/work/sync").set("Origin", "https://cross-site.test").expect(403);
  });

  it("replays the original created card and rejects a changed request with the same key", async () => {
    const send = (body: object) => client.post("/api/products/work/cards").set("Idempotency-Key", "same").send(body);
    const first = await send(createBody).expect(201);
    const second = await send({ title: createBody.title, body: createBody.body, kind: "bug" }).expect(201);
    expect(first.body.card.id).toBeDefined();
    expect(second.body).toEqual(first.body);
    const conflict = await send({ ...createBody, title: "A different title" }).expect(409);
    expect(conflict.body.code).toBe("idempotency_conflict");
    expect(store.listCards("work")).toHaveLength(1);
    await client.post("/api/products/work/cards").send(createBody).expect(400);
  });

  it("wraps a product and persists board changes and filtering", async () => {
    const wrapped = { ...manifest.product, name: "Second product", slug: "second" };
    await client.post("/api/products").send(wrapped).expect(201);
    const boardRequest = { name: "Mobile", filter: { any: [{ pathPrefix: "mobile/" }] } };
    await client.post("/api/products/second/boards").send(boardRequest).expect(201);
    await client.post("/api/products/second/boards").send(boardRequest).expect(201);
    const response = await client.patch("/api/products/second/boards/mobile").send({ name: "Mobile fixes" }).expect(200);
    expect(response.body.board.name).toBe("Mobile fixes");
    expect(loadManifests(configsDir)[0]?.boards.map(({ id }) => id)).toEqual(["global", "mobile", "mobile-2"]);
    await client.post("/api/products/second/cards").set("Idempotency-Key", "board-card")
      .send({ ...createBody, paths: ["mobile/screen.ts"] }).expect(201);
    const filtered = await client.get("/api/products/second/cards?board=mobile").expect(200);
    expect(filtered.body.cards).toHaveLength(1);
    await client.delete("/api/products/second/boards/global").expect(409);
    await client.delete("/api/products/second/boards/mobile").expect(204);
    expect(loadManifests(configsDir)[0]?.boards.map(({ id }) => id)).toEqual(["global", "mobile-2"]);
  });

  it("rejects same-vendor routes, tracks activity, and blocks route changes during active runs", async () => {
    const created = await client.post("/api/products/work/cards").set("Idempotency-Key", "run-card").send(createBody).expect(201);
    const id = created.body.card.id;
    await client.patch(`/api/cards/${id}`).send({
      route: { ...manifest.route, reviewer: { provider: "openai", model: null } }
    }).expect(400);
    await client.post(`/api/cards/${id}/runs`).send({ mode: "plan" }).expect(201);
    store.updateCard(id, { planApproval: "pending", planRunId: "run" });
    await client.patch(`/api/cards/${id}`).send({ column: "ready", planApproval: "approved" }).expect(409);
    store.updateRun("run", { status: "planned" });
    await client.patch(`/api/cards/${id}`).send({ column: "ready", planApproval: "approved", planRunId: "run" }).expect(200);
    expect(store.listActivity("work", "2000-01-01").map(({ kind }) => kind)).toEqual([
      "plan_approved", "column_change", "card_created"
    ]);
    await client.post(`/api/cards/${id}/runs`).send({ mode: "build" }).expect(201);
    await client.patch(`/api/cards/${id}`).send({
      route: { ...manifest.route, reviewer: { provider: "cursor", model: null } }
    }).expect(409).expect(({ body }) => expect(body.code).toBe("run_in_progress"));
    await client.get("/api/runs/run/artifacts/plan").expect(200, "# Plan");
    await client.post("/api/runs/run/cancel").expect(409);
    await client.post("/api/runs/run-2/cancel").expect(200).expect(({ body }) => expect(body.run.status).toBe("failed"));
  });

  it("refuses plan approval without a fresh Plan Card and resets it when the request text changes", async () => {
    const created = await client.post("/api/products/work/cards").set("Idempotency-Key", "approve").send(createBody).expect(201);
    const id = created.body.card.id;
    const approve = () => client.patch(`/api/cards/${id}`).send({ planApproval: "approved" });

    // No plan run yet.
    await approve().expect(409).expect(({ body }) => {
      expect(body).toMatchObject({ code: "plan_required", error: "Generate a Plan Card before approving this card." });
    });
    // Clients cannot fake a pending plan.
    await client.patch(`/api/cards/${id}`).send({ planApproval: "pending" }).expect(400);
    // Pending without any run that wrote a plan is still refused.
    store.updateCard(id, { planApproval: "pending" });
    await approve().expect(409);

    await client.post(`/api/cards/${id}/runs`).send({ mode: "plan" }).expect(201);
    store.updateRun("run", { status: "planned" });
    await approve().expect(200).expect(({ body }) => expect(body.card.planApproval).toBe("approved"));

    // Editing the title or body invalidates the approval.
    await client.patch(`/api/cards/${id}`).send({ body: "Checkout errors on reload and on back." }).expect(200)
      .expect(({ body }) => expect(body.card.planApproval).toBe("none"));
    await approve().expect(409);
    // An edit plus an approval in one request is refused too.
    store.updateCard(id, { planApproval: "pending" });
    await client.patch(`/api/cards/${id}`).send({ title: "New title", planApproval: "approved" }).expect(409);
    expect(store.getCard(id)).toMatchObject({ title: createBody.title, planApproval: "pending" });
    // Re-sending the same text is not an edit.
    await client.patch(`/api/cards/${id}`).send({ title: createBody.title }).expect(200)
      .expect(({ body }) => expect(body.card.planApproval).toBe("pending"));
  });

  it("suggests open cards that share plan paths, under the size cap", async () => {
    const plans = new Map<string, string>();
    const orch: Orchestrator = { ...fakeOrchestrator(), pendingPlanForCard: card => plans.get(card.id) ?? null };
    client = request(makeApp({ orchestrator: orch }));
    const make = async (key: string, title: string) =>
      (await client.post("/api/products/work/cards").set("Idempotency-Key", key).send({ ...createBody, title }).expect(201)).body.card.id as string;
    const current = await make("b1", "Current");
    const near = await make("b2", "Near");
    const far = await make("b3", "Far");
    const big = await make("b4", "Big");
    const plan = (size: string, path: string) => `## Plain-English Summary\n\nSize: ${size}\n\n## Files\n\n- \`${path}\`\n`;
    plans.set(current, plan("S", "web/src/checkout.ts"));
    plans.set(near, plan("S", "web/src/checkout.ts"));
    plans.set(far, plan("S", "server/src/other.ts"));
    plans.set(big, plan("M", "web/src/checkout.ts"));
    const { body } = await client.get(`/api/cards/${current}/bundle-suggestions`).expect(200);
    expect(body.suggestions.map((s: { id: string }) => s.id)).toEqual([near]);
    await client.get(`/api/cards/${current}/bundle-suggestions`).query({ accepted: near }).expect(200)
      .expect(({ body }) => expect(body.suggestions).toEqual([]));
    await client.get(`/api/cards/${current}/bundle-suggestions`).query({ accepted: "missing" }).expect(400)
      .expect(({ body }) => expect(body.code).toBe("invalid_bundle_selection"));
    await client.get(`/api/cards/${current}/bundle-suggestions`).query({ accepted: current }).expect(400);
    store.updateCard(near, { column: "building" });
    await client.get(`/api/cards/${current}/bundle-suggestions`).expect(200)
      .expect(({ body }) => expect(body.suggestions).toEqual([]));
    await client.get(`/api/cards/${current}/bundle-suggestions`).query({ accepted: near }).expect(400);
    await client.get("/api/cards/missing/bundle-suggestions").expect(404);
  });

  it("accepts a shared Size S card with plan approval and clears it when scope changes", async () => {
    const plan = "Size: S\n\n## Files\n- `web/src/checkout.ts`\n";
    const plans = new Map<string, string>();
    client = request(makeApp({ orchestrator: {
      ...fakeOrchestrator(), isPlanCurrent: () => true,
      pendingPlanForCard: card => plans.get(card.id) ?? null
    } }));
    const make = async (key: string) =>
      (await client.post("/api/products/work/cards").set("Idempotency-Key", key).send(createBody).expect(201)).body.card.id as string;
    const current = await make("bundle-approve-base");
    const selected = await make("bundle-approve-other");
    const unrelated = await make("bundle-approve-far");
    plans.set(current, plan);
    plans.set(selected, plan);
    plans.set(unrelated, "Size: S\n\n## Files\n- `server/src/other.ts`\n");
    await client.post(`/api/cards/${current}/runs`).send({ mode: "plan" }).expect(201);
    store.updateRun("run", { status: "planned" });
    store.updateCard(current, { planApproval: "pending", planRunId: "run" });

    await client.patch(`/api/cards/${current}`).send({ bundleCardId: selected }).expect(400);
    await client.patch(`/api/cards/${current}`).send({ planApproval: "approved", bundleCardId: unrelated }).expect(409)
      .expect(({ body }) => expect(body.code).toBe("bundle_unavailable"));
    await client.patch(`/api/cards/${current}`).send({ planApproval: "approved", bundleCardId: selected }).expect(200)
      .expect(({ body }) => expect(body.card.bundleCardId).toBe(selected));
    expect(store.getCard(current)?.bundleCardId).toBe(selected);
    await client.patch(`/api/cards/${current}`).send({ body: "Changed scope" }).expect(200)
      .expect(({ body }) => expect(body.card.bundleCardId).toBeNull());
  });

  it("caps bundle candidate plan reads and still counts a selected older card", async () => {
    const plan = "## Plain-English Summary\n\nSize: S\n\n## Files\n\n- `web/src/checkout.ts`\n";
    const current = store.createCard({
      id: "bundle-current", productSlug: "work", boardId: "global", column: "ready",
      priority: "none", kind: "bug", title: "Current", body: "", paths: [],
      issue: null, route: manifest.route, labelSync: "not-applicable"
    });
    for (let index = 0; index < 101; index++) {
      store.createCard({
        id: `bundle-${index}`, productSlug: "work", boardId: "global", column: "ready",
        priority: "none", kind: "bug", title: `Candidate ${index}`, body: "", paths: [],
        issue: null, route: manifest.route, labelSync: "not-applicable"
      });
    }
    const reads: string[] = [];
    const orch: Orchestrator = {
      ...fakeOrchestrator(),
      pendingPlanForCard: card => { reads.push(card.id); return plan; }
    };
    client = request(makeApp({ orchestrator: orch }));
    await client.get(`/api/cards/${current.id}/bundle-suggestions`).expect(200)
      .expect(({ body }) => expect(body.truncated).toBe(true));
    expect(reads).toHaveLength(101);
    expect(reads).not.toContain("bundle-0");

    reads.length = 0;
    await client.get(`/api/cards/${current.id}/bundle-suggestions`).query({ accepted: "bundle-0" }).expect(200)
      .expect(({ body }) => {
        expect(body.suggestions).toEqual([]);
        expect(body.truncated).toBe(false);
      });
    expect(reads).toHaveLength(102);
    expect(reads).toContain("bundle-0");

    reads.length = 0;
    await client.get(`/api/cards/${current.id}/bundle-suggestions`)
      .query({ accepted: ["bundle-0", "bundle-1"] }).expect(400)
      .expect(({ body }) => expect(body.code).toBe("invalid_bundle_selection"));
    expect(reads).toHaveLength(1);
  });

  it("refuses plan approval when Size is L", async () => {
    const largePlan = "## Plain-English Summary\n\nToo big.\n\nSize: L\n";
    const orch: Orchestrator = {
      ...fakeOrchestrator(),
      isPlanCurrent: () => true,
      pendingPlanForCard: () => largePlan,
      readArtifact: (_id, name) => (name === "plan" ? largePlan : null)
    };
    client = request(makeApp({ orchestrator: orch }));
    const created = await client.post("/api/products/work/cards").set("Idempotency-Key", "large-plan").send(createBody).expect(201);
    const id = created.body.card.id;
    await client.post(`/api/cards/${id}/runs`).send({ mode: "plan" }).expect(201);
    store.updateCard(id, { planApproval: "pending", planRunId: "run" });
    store.updateRun("run", { status: "planned" });
    await client.patch(`/api/cards/${id}`).send({ planApproval: "approved", planRunId: "run" }).expect(409).expect(({ body }) => {
      expect(body.code).toBe("plan_too_large");
    });
  });

  it("creates linked child cards when the owner accepts a suggested split", async () => {
    const plan = "## Plain-English Summary\n\nSize: L\n\n## Suggested split\n- One | Size: S | Paths: a/** | Check: works\n- Two | Size: M | Paths: b/** | Check: also works\n\n---\n";
    client = request(makeApp({ orchestrator: { ...fakeOrchestrator(), pendingPlanForCard: () => plan } }));
    const created = await client.post("/api/products/work/cards").set("Idempotency-Key", "split").send(createBody).expect(201);
    const id = created.body.card.id;
    const res = await client.post(`/api/cards/${id}/split`).send({}).expect(201);
    expect(res.body.cards.map((c: { title: string }) => c.title)).toEqual(["One", "Two"]);
    expect(res.body.cards[0].body).toContain(id);
    await client.post(`/api/cards/${id}/split`).send({}).expect(409).expect(({ body }) => expect(body.code).toBe("already_split"));
  });

  it("splits a blocked too-large plan and refuses one that fits", async () => {
    let plan = "## Plain-English Summary\n\nSize: L\n\n## Suggested split\n- One | Size: S | Paths: a/** | Check: ok\n";
    client = request(makeApp({ orchestrator: { ...fakeOrchestrator(), splittablePlanForCard: () => plan } }));
    const created = await client.post("/api/products/work/cards").set("Idempotency-Key", "split-blocked").send(createBody).expect(201);
    const id = created.body.card.id;
    plan = plan.replace("Size: L", "Size: M");
    await client.post(`/api/cards/${id}/split`).send({}).expect(409).expect(({ body }) => expect(body.code).toBe("split_not_needed"));
    plan = plan.replace("Size: M", "Size: L");
    await client.post(`/api/cards/${id}/split`).send({}).expect(201);
  });

  describe("size exception", () => {
    const large = "## Plain-English Summary\n\nSize: L\n\n---\n";
    const setup = async (key: string) => {
      let current: { runId: string; markdown: string } | null = { runId: "run", markdown: large };
      client = request(makeApp({ orchestrator: {
        ...fakeOrchestrator(), sizeExceptionPlanForCard: () => current, isPlanCurrent: () => true,
        pendingPlanForCard: () => current?.markdown ?? null
      } }));
      const created = await client.post("/api/products/work/cards").set("Idempotency-Key", key).send(createBody).expect(201);
      const id = created.body.card.id as string;
      await client.post(`/api/cards/${id}/runs`).send({ mode: "plan" }).expect(201);
      store.updateRun("run", { status: "blocked" });
      return { id, set: (next: typeof current) => { current = next; } };
    };
    const grant = (id: string, body: object = { planRunId: "run", grantedBy: "Dan" }) =>
      client.post(`/api/cards/${id}/size-exception`).send(body);

    it("records who, when and which plan revision, and audits it", async () => {
      const { id } = await setup("sx-1");
      const res = await grant(id).expect(200);
      expect(res.body.card).toMatchObject({ planApproval: "pending", planRunId: "run" });
      expect(res.body.card.sizeException).toMatchObject({ planRunId: "run", grantedBy: "Dan", grantedAt: expect.any(String) });
      expect(store.listActivity("work", "1970-01-01T00:00:00Z")).toEqual(
        expect.arrayContaining([expect.objectContaining({ kind: "size_exception_granted", cardId: id })])
      );
    });

    it("rejects a stale plan, bad input and a plan within the cap", async () => {
      const { id, set } = await setup("sx-2");
      await grant(id, { planRunId: "old", grantedBy: "Dan" }).expect(409).expect(({ body }) => expect(body.code).toBe("plan_changed"));
      await grant(id, { planRunId: "run", grantedBy: "Dan", extra: 1 }).expect(400);
      await grant(id, { planRunId: "run", grantedBy: " " }).expect(400);
      set({ runId: "run", markdown: large.replace("Size: L", "Size: M") });
      await grant(id).expect(409).expect(({ body }) => expect(body.code).toBe("size_exception_not_needed"));
    });

    it("clears when card scope changes and can be withdrawn", async () => {
      const { id } = await setup("sx-3");
      await grant(id).expect(200);
      const edited = await client.patch(`/api/cards/${id}`).send({ title: "Changed scope" }).expect(200);
      expect(edited.body.card).toMatchObject({ sizeException: null, planApproval: "none", planRunId: null });
      await client.delete(`/api/cards/${id}/size-exception`).expect(409).expect(({ body }) => expect(body.code).toBe("size_exception_missing"));
      await grant(id).expect(200);
      const withdrawn = await client.delete(`/api/cards/${id}/size-exception`).expect(200);
      expect(withdrawn.body.card).toMatchObject({ sizeException: null, planApproval: "none" });
    });

    it("approves a covered plan only through the normal approval path", async () => {
      const { id } = await setup("sx-4");
      await grant(id).expect(200);
      await client.patch(`/api/cards/${id}`).send({ planApproval: "approved" }).expect(200)
        .expect(({ body }) => expect(body.card.planApproval).toBe("approved"));
    });
  });

  it("guards the exact plan reviewed and validates scope inside the approval write", async () => {
    const created = await client.post("/api/products/work/cards").set("Idempotency-Key", "scoped").send(createBody).expect(201);
    const path = `/api/cards/${created.body.card.id}`;
    await client.post(`${path}/runs`).send({ mode: "plan" }).expect(201);
    store.updateRun("run", { status: "planned" });
    store.updateCard(created.body.card.id, { planApproval: "pending", planRunId: "run" });
    const approval = { planApproval: "approved", planRunId: "run" };
    await client.patch(path).send({ planRunId: "untrusted" }).expect(400);
    await client.patch(path).send({ ...approval, planRunId: "old" }).expect(409)
      .expect(({ body }) => expect(body.code).toBe("plan_changed"));
    for (const change of [{ kind: "feature" }, { paths: ["src/other.ts"] }]) {
      await client.patch(path).send({ ...approval, ...change }).expect(409);
    }
    const invalid = request(makeApp({ orchestrator: { ...fakeOrchestrator(), isPlanCurrent: () => false } }));
    await invalid.patch(path).send(approval).expect(409);
    expect(store.getCard(created.body.card.id)).toMatchObject({ planApproval: "pending", planRunId: "run", paths: [], kind: "bug" });
    await client.patch(path).send({ ...approval, priority: "high" }).expect(200);
    await client.patch(path).send({ paths: ["src/other.ts"] }).expect(200)
      .expect(({ body }) => expect(body.card).toMatchObject({ planApproval: "none", planRunId: null }));
  });

  it("approves only an intact artifact produced by the demo orchestrator", async () => {
    const runtime = openRuntime({ root: configsDir, demo: true, env: { FACTORY_FAST_DEMO: "1" } });
    try {
      const api = request(createHttp({ ...runtime, serveUi: false }));
      runtime.store.upsertProduct(manifest);
      const created = await api.post("/api/products/work/cards").set("Idempotency-Key", "binding").send(createBody).expect(201);
      const path = `/api/cards/${created.body.card.id}`;
      async function plan() {
        const { body } = await api.post(`${path}/runs`).send({ mode: "plan" });
        const id = body.run.id;
        const completed = await runtime.orchestrator.waitForRun(id);
        expect(completed?.status).toBe("planned");
        return id;
      }
      const stale = await plan();
      const current = await plan();
      const approve = (planRunId: string) => api.patch(path).send({ planApproval: "approved", planRunId });
      await approve(stale).expect(409).expect(({ body }) => expect(body.code).toBe("plan_changed"));
      const original = runtime.orchestrator.readArtifact(current, "plan")!;
      const artifact = join(runtime.orchestrator.runsDir, current, "plan.md");
      writeFileSync(artifact, "Replacement content");
      await approve(current).expect(409).expect(({ body }) => expect(body.code).toBe("plan_required"));
      writeFileSync(artifact, original);
      await approve(current).expect(200);
    } finally {
      runtime.store.close();
    }
  });

  it("checks write capability on card routes and product defaults", async () => {
    const live = request(makeApp({
      github: createGithub(store, { mode: "live" }),
      providers: { ...providers, getHealth: () => ({ ...demoHealth, supportsWrite: false }) }
    }));
    const created = await live.post("/api/products/work/cards").set("Idempotency-Key", "route").send(createBody).expect(201);
    for (const path of [`/api/cards/${created.body.card.id}`, "/api/products/work/route"]) {
      await live.patch(path).send({ route: manifest.route }).expect(400)
        .expect(({ body }) => expect(body.code).toBe("invalid_route"));
    }
  });

  it("rolls back idle card and product changes if the manifest was edited on disk", async () => {
    const created = await client.post("/api/products/work/cards").set("Idempotency-Key", "rollback").send(createBody).expect(201);
    const changed = { ...manifest, product: { ...manifest.product, name: "Edited on disk" } };
    writeFileSync(join(configsDir, "work.factory.config.json"), JSON.stringify(changed));
    const route = { ...manifest.route, planner: { provider: "cursor", model: null } };
    await client.patch("/api/products/work/route").send({ route, applyToIdleCards: true }).expect(409)
      .expect(({ body }) => expect(body.code).toBe("config_conflict"));
    expect(store.getCard(created.body.card.id)?.route).toEqual(manifest.route);
    expect(store.getProduct("work")?.manifest).toEqual(manifest);
    expect(loadManifests(configsDir)[0]?.product.name).toBe("Edited on disk");
  });

  it("lists the board adapter and syncs through it", async () => {
    await client.get("/api/products").expect(200).expect(({ body }) => {
      expect(body.products).toEqual([expect.objectContaining({ slug: "work", boardAdapter: "github-issues", mode: "demo" })]);
    });
    await client.post("/api/products/work/sync").expect(200).expect(({ body }) => {
      expect(body).toMatchObject({ source: "demo", imported: 0 });
    });

    const builtin = structuredClone(manifest);
    builtin.product.slug = "local";
    builtin.board.adapter = "builtin";
    store.upsertProduct(builtin);
    await client.post("/api/products/local/sync").expect(200).expect(({ body }) => {
      expect(body).toMatchObject({ source: "builtin", imported: 0, updated: 0 });
    });

    const calls: string[] = [];
    const custom = request(makeApp({
      boardAdapterFor: (m) => ({
        kind: "trello",
        syncCards: async () => { calls.push(m.product.slug); throw new Error("Trello request failed (HTTP 500)."); },
        postPlanCard: async () => {}, checkApproval: async () => ({ approved: false, approver: null, reason: "" }),
        moveCard: async () => {}, postResult: async () => {}
      })
    }));
    await custom.post("/api/products/work/sync").expect(503).expect(({ body }) => {
      expect(body).toMatchObject({ code: "board_unavailable" });
      expect(body.error).toContain("trello");
    });
    expect(calls).toEqual(["work"]);
  });

  it("requires a bearer token on every /api route but health when remote access is enabled", async () => {
    const remote = request(makeApp({ remote: { token: TOKEN } }));
    await remote.get("/api/health").set("Host", "factory.example.test").expect(200);
    await remote.post("/api/products").type("json").send("{").expect(401);
    await remote.post("/api/health").expect(401);
    await remote.get("/api/products").set("Host", "factory.example.test").expect(401)
      .expect("WWW-Authenticate", /Bearer/)
      .expect(({ body }) => expect(body).toMatchObject({ code: "unauthorized" }));
    await remote.get("/api/products").set("Authorization", `Bearer ${TOKEN.slice(0, -1)}x`).expect(401);
    await remote.get("/api/products").set("Authorization", `Bearer ${TOKEN}extra`).expect(401);
    await remote.get("/api/products").set("Authorization", "Basic abc").expect(401);
    await remote.get("/api/products").set("Host", "factory.example.test").set("Authorization", `Bearer ${TOKEN}`).expect(200);
    await remote.post("/api/products/work/sync").set("Host", "factory.example.test")
      .set("Origin", "https://cross-site.test").set("Authorization", `Bearer ${TOKEN}`).expect(403);
    await remote.post("/api/products/work/sync").set("Host", "factory.example.test")
      .set("Origin", "http://factory.example.test").set("Authorization", `Bearer ${TOKEN}`).expect(200);
    // Loopback-only mode ignores tokens and still rejects foreign hosts.
    await client.get("/api/products").set("Host", "factory.example.test").set("Authorization", `Bearer ${TOKEN}`).expect(403);
  });

  it("refuses a non-loopback bind unless remote access and a long token are both set", () => {
    expect(resolveBindPolicy("127.0.0.1", {})).toEqual({ ok: true, remote: null });
    expect(resolveBindPolicy("::1", {})).toEqual({ ok: true, remote: null });
    expect(resolveBindPolicy("127.0.0.1", { INFINITE_ARMS_ALLOW_REMOTE: "1" })).toMatchObject({ ok: false });
    expect(resolveBindPolicy("localhost", { INFINITE_ARMS_ALLOW_REMOTE: "1", INFINITE_ARMS_API_TOKEN: TOKEN }))
      .toEqual({ ok: true, remote: { token: TOKEN } });
    expect(resolveBindPolicy("0.0.0.0", {})).toMatchObject({ ok: false });
    expect(resolveBindPolicy("0.0.0.0", { INFINITE_ARMS_API_TOKEN: TOKEN })).toMatchObject({ ok: false });
    expect(resolveBindPolicy("0.0.0.0", { INFINITE_ARMS_ALLOW_REMOTE: "1", INFINITE_ARMS_API_TOKEN: "short" }))
      .toMatchObject({ ok: false, reason: expect.stringContaining("24") });
    expect(resolveBindPolicy("0.0.0.0", { INFINITE_ARMS_ALLOW_REMOTE: "1", INFINITE_ARMS_API_TOKEN: TOKEN }))
      .toEqual({ ok: true, remote: { token: TOKEN } });
  });

  it("serves no UI assets in headless mode", async () => {
    const webDist = mkdtempSync(join(tmpdir(), "infinite-arms-web-"));
    try {
      writeFileSync(join(webDist, "index.html"), "<!doctype html><title>UI</title>");
      await request(makeApp({ webDist })).get("/").set("Host", "127.0.0.1").expect(200, /UI/);
      await request(makeApp({ webDist, serveUi: false })).get("/").set("Host", "127.0.0.1").expect(404);
      await request(makeApp({ webDist, serveUi: false })).get("/api/health").expect(200);
    } finally {
      rmSync(webDist, { recursive: true, force: true });
    }
  });

  it("ends open run streams on shutdown", async () => {
    const created = await client.post("/api/products/work/cards").set("Idempotency-Key", "stream").send(createBody).expect(201);
    await client.post(`/api/cards/${created.body.card.id}/runs`).expect(201);
    const pending = client.get("/api/runs/run/events").expect(200);
    const response = pending.then((res) => res);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(endAllRunStreams()).toBeGreaterThanOrEqual(1);
    expect((await response).text).toContain("event: phase");
  });

  it("opens one demo issue per card and serves digest previews or an explicit off error", async () => {
    const created = await client.post("/api/products/work/cards").set("Idempotency-Key", "publish").send(createBody).expect(201);
    const path = `/api/cards/${created.body.card.id}/publish`;
    const [first, replay] = await Promise.all([client.post(path).expect(200), client.post(path).expect(200)]);
    expect(first.body.card.issue).toMatchObject({ state: "open" });
    expect(first.body.card.issue).toEqual(replay.body.card.issue);
    expect(store.listActivity("work", "2000-01-01").filter(({ kind }) => kind === "issue_published")).toHaveLength(1);
    await client.get("/api/products/work/digest/preview?cadence=weekly").expect(200);
    await client.post("/api/products/work/digest/send").send({ cadence: "weekly" }).expect(409)
      .expect(({ body }) => expect(body.code).toBe("mail_not_configured"));
  });

  it("updates a product default route, rejects same-vendor critic, and updates idle open cards", async () => {
    const openCard = await client.post("/api/products/work/cards").set("Idempotency-Key", "route-open").send(createBody).expect(201);
    const activeCard = await client.post("/api/products/work/cards").set("Idempotency-Key", "route-active")
      .send({ ...createBody, title: "Running card" }).expect(201);
    const doneCard = await client.post("/api/products/work/cards").set("Idempotency-Key", "route-done")
      .send({ ...createBody, title: "Shipped card" }).expect(201);
    await client.patch(`/api/cards/${doneCard.body.card.id}`).send({ column: "done" }).expect(200);
    await client.post(`/api/cards/${activeCard.body.card.id}/runs`).expect(201);

    await client.patch("/api/products/work/route").send({
      route: {
        planner: { provider: "claude", model: null },
        builder: { provider: "codex", model: null },
        reviewer: { provider: "openai", model: null }
      }
    }).expect(400);

    const nextRoute = {
      planner: { provider: "codex", model: "gpt-6.2-sol" },
      builder: { provider: "claude", model: null },
      reviewer: { provider: "tfcode", model: null }
    };
    await client.patch("/api/products/work/route").send({ route: nextRoute, applyToIdleCards: true }).expect(200)
      .expect(({ body }) => {
        expect(body.manifest.route).toEqual(nextRoute);
        expect(body.updatedCards).toBe(1);
        expect(body.skippedActiveCards).toBe(1);
      });

    expect(store.getProduct("work")?.manifest.route).toEqual(nextRoute);
    expect(store.getCard(openCard.body.card.id)?.route).toEqual(nextRoute);
    expect(store.getCard(activeCard.body.card.id)?.route).not.toEqual(nextRoute);
    expect(store.getCard(doneCard.body.card.id)?.route).not.toEqual(nextRoute);
  });

  it("catches up with events persisted outside the HTTP process and closes on stale recovery", async () => {
    const created = await client.post("/api/products/work/cards").set("Idempotency-Key", "external-sse").send(createBody).expect(201);
    await client.post(`/api/cards/${created.body.card.id}/runs`).expect(201);
    const stream = client.get("/api/runs/run/events").timeout(3500).expect(200).then((res) => res);
    await new Promise((resolve) => setTimeout(resolve, 50));
    store.appendRunEvent("run", "log", { text: "daemon output" });
    store.updateRun("run", { status: "failed" });
    const { text } = await stream;
    expect(text).toContain("daemon output");
    expect(text).toContain("event: done");
    expect(text).toContain('"status":"failed"');
    expect(endAllRunStreams()).toBe(0);
  });

  it("replays only events after Last-Event-ID, redacts log text, and ends on done", async () => {
    const created = await client.post("/api/products/work/cards").set("Idempotency-Key", "sse").send(createBody).expect(201);
    await client.post(`/api/cards/${created.body.card.id}/runs`).expect(201);
    store.appendRunEvent("run", "log", { stream: "stdout", text: "\u001b[31msk-example123456\u001b[0m" });
    store.appendRunEvent("run", "done", { status: "planned" });
    const stream = await client.get("/api/runs/run/events").set("Last-Event-ID", "1").expect(200)
      .expect("Content-Type", /text\/event-stream/);
    expect(stream.text).toBe(
      'id: 2\nevent: log\ndata: {"stream":"stdout","text":"[redacted]"}\n\nid: 3\nevent: done\ndata: {"status":"planned"}\n\n'
    );
    await client.get("/api/runs/run/events").set("Last-Event-ID", "3").expect(200, "");
  });
});
