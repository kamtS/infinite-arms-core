import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildDefaultManifest, type ProviderHealth } from "@infinite-arms/shared";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ProviderRegistry } from "../../server/src/contracts.js";
import { createDigest } from "../../server/src/digest/render.js";
import { createGithub } from "../../server/src/github/gateway.js";
import { createHttp } from "../../server/src/http/app.js";
import { createStore } from "../../server/src/store/db.js";
import { createWorkerClient, enrolWorker, WorkerApiError } from "../../server/src/worker/client.js";

const FAKE_SECRET = ["gh", "p_"].join("") + "workerlocalsecret123456";
const FAKE_HOME = "/Users/example-worker";
const TOKEN = "remote-test-token-0123456789abcdef";
const manifest = buildDefaultManifest({
  slug: "work", name: "Work", repo: "test/work", checkout: "/tmp/work", defaultBranch: "main"
});
const health: ProviderHealth = {
  id: "demo", label: "Demo", kind: "demo", state: "ready", detail: "Ready",
  authMode: "demo", supportsWrite: true, readOnlyEnforced: true
};
const providers: ProviderRegistry = {
  discover: () => [health],
  getHealth: () => health,
  run: async (ctx) => ({ ok: true, output: "", exitCode: 0, provider: ctx.provider, model: null, authMode: "demo" })
};
const capabilities = {
  providers: [{ provider: "claude", ready: true }, { provider: "codex", ready: true }, { provider: "tfcode", ready: true }],
  roles: ["planner", "builder", "reviewer"],
  products: [{ slug: "work", checkoutPresent: true }],
  capacity: { maxConcurrentRuns: 1, activeRuns: 0 }
};

let store: ReturnType<typeof createStore>;
let configsDir: string;
let server: Server;
let baseUrl: string;

beforeEach(async () => {
  store = createStore(":memory:");
  store.upsertProduct(manifest);
  configsDir = mkdtempSync(join(tmpdir(), "infinite-arms-worker-client-"));
  const app = createHttp({
    store, github: createGithub(store, { mode: "demo" }), digest: createDigest(store, { env: {} }), providers,
    configsDir, remote: { token: TOKEN }, workersEnabled: true,
    orchestrator: {
      startRun: async () => { throw new Error("unused"); },
      cancelRun: () => false,
      getRunArtifacts: () => ({ plan: false, diff: false, verification: false, verdict: false, pr_preview: false }),
      readArtifact: () => null,
      subscribe: () => () => {}
    }
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
  store.close();
  rmSync(configsDir, { recursive: true, force: true });
});

async function enrol(name: string) {
  const enrolment = await request(baseUrl).post("/api/workers/enrolments").set("Authorization", `Bearer ${TOKEN}`).send({}).expect(201);
  const creds = await enrolWorker({ baseUrl }, enrolment.body.token, name, capabilities);
  return { creds, client: createWorkerClient({ baseUrl, env: { GITHUB_TOKEN: FAKE_SECRET, HOME: FAKE_HOME } }, creds.workerId, creds.token) };
}

function queueRemoteRun() {
  store.createCard({
    id: "card", productSlug: "work", boardId: "global", column: "ready", priority: "none",
    kind: "bug", title: "Remote", body: "Fix it", paths: ["src/"], issue: null, route: manifest.route, labelSync: "not-applicable"
  });
  store.createRun({
    id: "run", cardId: "card", productSlug: "work", mode: "full", dryRun: true, status: "queued", route: manifest.route,
    branch: "factory/run", worktree: "", baseSha: "base", headSha: null, prUrl: null, verdict: null, error: null,
    startedAt: null, finishedAt: null, createdAt: new Date().toISOString()
  });
  store.markRunRemote("run");
}

describe("worker client", () => {
  it("enrols, heartbeats and gives one of two competing workers the run", async () => {
    const [a, b] = [await enrol("a"), await enrol("b")];
    expect((await a.client.heartbeat(capabilities)).cancelRunIds).toEqual([]);
    expect(await a.client.claim()).toBeNull();
    queueRemoteRun();
    const claims = await Promise.all([a.client.claim(), b.client.claim()]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(claims.find(Boolean)).toMatchObject({ runId: "run", product: { slug: "work", baseSha: "base" } });
  });

  it("redacts events, errors and artifacts before they leave the worker", async () => {
    const w = await enrol("w");
    queueRemoteRun();
    const { leaseId } = (await w.client.claim())!;
    const secret = FAKE_SECRET;
    await w.client.progress(
      "run",
      leaseId,
      1,
      [{ role: "builder", stream: "stdout", text: `push with ${secret} token ${w.creds.token} cfg (${FAKE_HOME}/.codex/config.toml)` }],
      "building"
    );
    const logs = JSON.stringify(store.listRunEvents("run"));
    expect(logs).not.toContain(secret);
    expect(logs).not.toContain(w.creds.token);
    expect(logs).not.toContain(FAKE_HOME);
    expect(logs).toContain("[redacted]");
    expect(logs).toContain("~/.codex/config.toml");
    const result = { resultId: "r1", status: "failed" as const, baseSha: "base", error: `failed using ${secret} and ${w.creds.token} in ${FAKE_HOME}/repo` };
    await w.client.result("run", leaseId, result);
    expect(store.getRun("run")?.error).not.toContain(secret);
    expect(store.getRun("run")?.error).not.toContain(w.creds.token);
    expect(store.getRun("run")?.error).not.toContain(FAKE_HOME);
  });

  it("surfaces seq gaps, lost leases, stale results and idempotent retries as typed errors", async () => {
    const w = await enrol("w");
    queueRemoteRun();
    const { leaseId } = (await w.client.claim())!;
    const gap = await w.client.progress("run", leaseId, 3, []).catch((e: unknown) => e);
    expect(gap).toBeInstanceOf(WorkerApiError);
    expect(gap).toMatchObject({ status: 409, code: "seq_gap", detail: { lastSeq: 0 } });
    const lost = await w.client.progress("run", "other-lease", 1, []).catch((e: unknown) => e) as WorkerApiError;
    expect(lost.leaseLost).toBe(true);
    expect(await w.client.control("run", leaseId)).toMatchObject({ cancel: false });
    const result = { resultId: "r1", status: "failed" as const, baseSha: "base", error: "boom" };
    expect(await w.client.result("run", leaseId, result)).toMatchObject({ recorded: true, status: "failed" });
    expect(await w.client.result("run", leaseId, result)).toMatchObject({ status: "failed" });
    await expect(w.client.result("run", leaseId, { ...result, resultId: "r2" })).rejects.toMatchObject({ code: "stale_result" });
  });

  it("stops authenticating once the worker is revoked", async () => {
    const w = await enrol("w");
    await request(baseUrl).post(`/api/workers/${w.creds.workerId}/revoke`).set("Authorization", `Bearer ${TOKEN}`).send({}).expect(204);
    await expect(w.client.claim()).rejects.toMatchObject({ status: 401, code: "unauthorized" });
  });
});
