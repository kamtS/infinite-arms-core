import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildDefaultManifest, type ProviderHealth, type ProviderId } from "@infinite-arms/shared";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ProviderExecutionResult, ProviderRegistry, ProviderRunContext } from "../../server/src/contracts.js";
import { createDigest } from "../../server/src/digest/render.js";
import { createGithub } from "../../server/src/github/gateway.js";
import { createHttp } from "../../server/src/http/app.js";
import { createOrchestrator } from "../../server/src/orchestrator/run.js";
import { createStore } from "../../server/src/store/db.js";
import { buildWorkerCapabilities, createWorkerAgent, type WorkerRunOutcome } from "../../server/src/worker/agent.js";
import { createWorkerClient, enrolWorker } from "../../server/src/worker/client.js";

const ADMIN_TOKEN = "failure-modes-coordinator-token-012345";

function gitSync(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }
  }).trim();
}

function makeTempRepo(root: string, name = "repo"): { checkout: string; baseSha: string } {
  const checkout = path.join(root, name);
  mkdirSync(path.join(checkout, "src"), { recursive: true });
  writeFileSync(path.join(checkout, "src", "app.ts"), "export const value = 1;\n");
  writeFileSync(
    path.join(checkout, "check.mjs"),
    [
      'import { readFileSync } from "node:fs";',
      'const text = readFileSync("src/app.ts", "utf8");',
      'if (!text.includes("value = 2")) { console.error("expected value = 2"); process.exit(1); }',
      'console.log("verify ok");'
    ].join("\n")
  );
  gitSync(checkout, ["init", "-b", "main"]);
  gitSync(checkout, ["config", "user.name", "Test"]);
  gitSync(checkout, ["config", "user.email", "test@example.com"]);
  gitSync(checkout, ["add", "."]);
  gitSync(checkout, ["commit", "-m", "initial"]);
  const baseSha = gitSync(checkout, ["rev-parse", "HEAD"]);
  return { checkout, baseSha };
}

function makeProviders(
  handler: (ctx: ProviderRunContext) => Promise<ProviderExecutionResult>
): ProviderRegistry {
  const ready = (id: ProviderId): ProviderHealth => ({
    id,
    label: id,
    kind: "cli",
    state: "ready",
    detail: "Ready",
    authMode: "subscription",
    supportsWrite: true,
    readOnlyEnforced: id !== "codex"
  });
  const list = [ready("claude"), ready("codex"), ready("tfcode")];
  return {
    discover: () => list,
    getHealth: (id) => list.find((p) => p.id === id) ?? ready(id),
    run: handler
  };
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const VALID_PLAN = [
  "# Plan Card: Bump value to 2",
  "",
  "## Plain-English Summary",
  "Update the application value from 1 to 2 so verification passes.",
  "",
  "Size: S",
  "Affected Area: Application module",
  "What I Need From You: Just approve this plan",
  "",
  "---",
  "",
  "## Technical Plan",
  "1. Update `src/app.ts` to export `value = 2`.",
  "",
  "## Risks",
  "- None."
].join("\n");

interface CoordinatorInstance {
  store: ReturnType<typeof createStore>;
  server: Server;
  baseUrl: string;
  port: number;
  close: () => Promise<void>;
}

let tmpRoot: string;
let dbPath: string;
let configsDir: string;
let runsDir: string;
let repoCheckout: string;
let baseSha: string;
let coordinator: CoordinatorInstance | null = null;

async function startCoordinator(port = 0): Promise<CoordinatorInstance> {
  const store = createStore(dbPath);
  const manifest = buildDefaultManifest({
    slug: "work",
    name: "Work",
    repo: "acme-org/work",
    checkout: path.join(tmpRoot, "absent-coordinator-checkout"),
    defaultBranch: "main"
  });
  manifest.board.adapter = "builtin";
  manifest.rules.requirePlanApproval = true;
  manifest.verify = [
    { id: "unit", cwd: ".", when: ["src/**"], commands: ["node ./check.mjs"] }
  ];
  if (!store.getProduct("work")) {
    store.upsertProduct(manifest);
  }

  const unusedCoordinatorProviders: ProviderRegistry = {
    discover: () => [],
    getHealth: (id) => ({
      id, label: id, kind: "cli", state: "missing", detail: "Coordinator has no providers",
      authMode: "subscription", supportsWrite: false, readOnlyEnforced: true
    }),
    run: async () => {
      throw new Error("Coordinator must never invoke local providers for remote runs.");
    }
  };
  const github = createGithub(store, { mode: "live" });
  const orchestrator = createOrchestrator({
    store,
    github,
    providers: unusedCoordinatorProviders,
    runsDir,
    mode: "live"
  });
  const app = createHttp({
    store,
    github,
    digest: createDigest(store, { env: {} }),
    providers: unusedCoordinatorProviders,
    orchestrator,
    configsDir,
    remote: { token: ADMIN_TOKEN },
    workersEnabled: true
  });
  const server = app.listen(port, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    server.once("listening", () => resolve());
    server.once("error", reject);
  });
  const boundPort = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${boundPort}`;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  };
  return { store, server, baseUrl, port: boundPort, close };
}

beforeEach(async () => {
  tmpRoot = realpathSync(mkdtempSync(path.join(tmpdir(), "infinite-arms-failure-modes-")));
  dbPath = path.join(tmpRoot, "factory.sqlite");
  configsDir = path.join(tmpRoot, "configs");
  runsDir = path.join(tmpRoot, "runs");
  mkdirSync(configsDir, { recursive: true });
  mkdirSync(runsDir, { recursive: true });
  ({ checkout: repoCheckout, baseSha } = makeTempRepo(tmpRoot));
  coordinator = await startCoordinator(0);
});

afterEach(async () => {
  if (coordinator) {
    await coordinator.close();
    coordinator = null;
  }
  rmSync(tmpRoot, { recursive: true, force: true });
});

async function createCard(baseUrl: string, title = "Bump value to 2") {
  const res = await request(baseUrl)
    .post("/api/products/work/cards")
    .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
    .set("Idempotency-Key", `card-${title}-${Math.random()}`)
    .send({ title, body: "Change value from 1 to 2.", kind: "feature", paths: ["src/app.ts"] })
    .expect(201);
  return res.body.card as { id: string };
}

async function enrolAgent(
  baseUrl: string,
  name: string,
  providers: ProviderRegistry,
  opts: {
    checkout?: string;
    worktreeRoot?: string;
    controlPollMs?: number;
    progressFlushMs?: number;
    heartbeatMs?: number;
    pollMs?: number;
    resultRetryDelayMs?: number;
    fetch?: typeof fetch;
    onOutcome?: (outcome: WorkerRunOutcome) => void;
  } = {}
) {
  const checkout = opts.checkout ?? repoCheckout;
  const products = [{ slug: "work", checkout, name: "Work", repo: "acme-org/work", baseRef: "main" }];
  const enrolment = await request(baseUrl)
    .post("/api/workers/enrolments")
    .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
    .send({})
    .expect(201);
  const caps = buildWorkerCapabilities({ providers, products, maxConcurrentRuns: 1 });
  const creds = await enrolWorker({ baseUrl }, enrolment.body.token, name, caps);
  const client = createWorkerClient({ baseUrl, fetch: opts.fetch }, creds.workerId, creds.token);
  const agent = createWorkerAgent({
    client,
    providers,
    products,
    worktreeRoot: opts.worktreeRoot,
    controlPollMs: opts.controlPollMs ?? 50,
    progressFlushMs: opts.progressFlushMs ?? 15,
    heartbeatMs: opts.heartbeatMs ?? 100,
    pollMs: opts.pollMs ?? 40,
    resultRetryDelayMs: opts.resultRetryDelayMs ?? 30,
    onOutcome: opts.onOutcome
  });
  return { creds, client, agent };
}

function defaultProviders(onCall?: (ctx: ProviderRunContext) => Promise<void> | void): ProviderRegistry {
  return makeProviders(async (ctx) => {
    await onCall?.(ctx);
    if (ctx.role === "planner") {
      return { ok: true, output: VALID_PLAN, exitCode: 0, provider: ctx.provider, model: ctx.model, authMode: "subscription" };
    }
    if (ctx.role === "builder") {
      writeFileSync(path.join(ctx.cwd, "src", "app.ts"), "export const value = 2;\n");
      return { ok: true, output: "Updated value to 2.", exitCode: 0, provider: ctx.provider, model: ctx.model, authMode: "subscription" };
    }
    return { ok: true, output: "- Looks clean.\nVERDICT: PASS", exitCode: 0, provider: ctx.provider, model: ctx.model, authMode: "subscription" };
  });
}

describe("remote worker failure modes", () => {
  it("gives one winner and zero duplicate side effects when two worker agents compete for one job", async () => {
    const baseUrl = coordinator!.baseUrl;
    const calls: string[] = [];
    const alpha = await enrolAgent(baseUrl, "worker-alpha", defaultProviders((ctx) => {
      calls.push(`alpha:${ctx.role}`);
    }), { worktreeRoot: path.join(tmpRoot, "wt-alpha") });
    const beta = await enrolAgent(baseUrl, "worker-beta", defaultProviders((ctx) => {
      calls.push(`beta:${ctx.role}`);
    }), { worktreeRoot: path.join(tmpRoot, "wt-beta") });

    const card = await createCard(baseUrl, "Competing build");
    const planRun = (await request(baseUrl)
      .post(`/api/cards/${card.id}/runs`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .send({ mode: "plan", remote: true, baseSha })
      .expect(202)).body.run;

    const planRace = await Promise.all([alpha.agent.claimAndRunOne(), beta.agent.claimAndRunOne()]);
    const planWinners = planRace.filter((o): o is WorkerRunOutcome => o !== null);
    expect(planWinners).toHaveLength(1);
    expect(planWinners[0]).toMatchObject({ runId: planRun.id, outcome: "completed", status: "planned" });
    expect(calls).toHaveLength(1);

    await request(baseUrl)
      .patch(`/api/cards/${card.id}`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .send({ planApproval: "approved", planRunId: planRun.id })
      .expect(200);

    const buildRun = (await request(baseUrl)
      .post(`/api/cards/${card.id}/runs`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .send({ mode: "build", remote: true, baseSha })
      .expect(202)).body.run;

    calls.length = 0;
    const buildRace = await Promise.all([alpha.agent.claimAndRunOne(), beta.agent.claimAndRunOne()]);
    const buildWinners = buildRace.filter((o): o is WorkerRunOutcome => o !== null);
    expect(buildWinners).toHaveLength(1);
    expect(buildWinners[0]).toMatchObject({ runId: buildRun.id, outcome: "completed", status: "pr_ready", verdict: "PASS" });
    // Exactly one worker executed builder + reviewer; the loser never touched a worktree.
    expect(calls).toHaveLength(2);
    expect(calls[0]!.split(":")[0]).toBe(calls[1]!.split(":")[0]);
  });

  it("sweeps an offline worker's expired lease on read, recovers via a requeued run, and rejects late results", async () => {
    const baseUrl = coordinator!.baseUrl;
    const offlineStarted = deferred();
    const releaseOffline = deferred();
    let offlineWorktree = "";

    const offline = await enrolAgent(baseUrl, "worker-offline", defaultProviders(async (ctx) => {
      if (ctx.role === "builder") {
        offlineWorktree = ctx.cwd;
        offlineStarted.resolve();
        await releaseOffline.promise;
      }
    }), { worktreeRoot: path.join(tmpRoot, "wt-offline"), controlPollMs: 0, progressFlushMs: 0 });
    const backup = await enrolAgent(baseUrl, "worker-backup", defaultProviders(), {
      worktreeRoot: path.join(tmpRoot, "wt-backup")
    });

    const card = await createCard(baseUrl, "Offline recovery");
    const planRun = (await request(baseUrl)
      .post(`/api/cards/${card.id}/runs`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .send({ mode: "plan", remote: true, baseSha })
      .expect(202)).body.run;
    await backup.agent.claimAndRunOne();
    await request(baseUrl)
      .patch(`/api/cards/${card.id}`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .send({ planApproval: "approved", planRunId: planRun.id })
      .expect(200);

    const firstBuild = (await request(baseUrl)
      .post(`/api/cards/${card.id}/runs`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .send({ mode: "build", remote: true, baseSha })
      .expect(202)).body.run;

    const offlineAttempt = offline.agent.claimAndRunOne();
    await offlineStarted.promise;
    const staleLeaseId = coordinator!.store.getRunLease(firstBuild.id)!.leaseId!;

    // Simulate worker-offline losing connectivity until its lease expires.
    coordinator!.store.extendLeases(offline.creds.workerId, -1);
    expect(coordinator!.store.getRun(firstBuild.id)?.status).toBe("building");

    // Even with zero workers heartbeating, coordinator reads and SSE streams immediately reflect worker_lost.
    const sseView = await request(baseUrl)
      .get(`/api/runs/${firstBuild.id}/events`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .expect(200);
    expect(sseView.text).toContain("event: done");
    expect(sseView.text).toContain("worker_lost");

    const runView = await request(baseUrl)
      .get(`/api/runs/${firstBuild.id}`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .expect(200);
    expect(runView.body.run).toMatchObject({ id: firstBuild.id, status: "failed", error: "worker_lost" });
    const cardsView = await request(baseUrl)
      .get("/api/products/work/cards")
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .expect(200);
    expect(cardsView.body.cards.find((c: { id: string }) => c.id === card.id)).toMatchObject({
      latestRunStatus: "failed",
      latestError: "worker_lost"
    });

    // Approval was spent when queuing the first build, so retrying requires explicit re-approval.
    const blockedRetry = (await request(baseUrl)
      .post(`/api/cards/${card.id}/runs`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .send({ mode: "build", remote: true, baseSha })
      .expect(201)).body.run;
    expect(blockedRetry.status).toBe("blocked");

    // Re-approve the saved Plan Card and requeue as a new run ID; backup worker completes it.
    await request(baseUrl)
      .patch(`/api/cards/${card.id}`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .send({ planApproval: "approved", planRunId: planRun.id })
      .expect(200);
    const requeued = (await request(baseUrl)
      .post(`/api/cards/${card.id}/runs`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .send({ mode: "build", remote: true, baseSha })
      .expect(202)).body.run;
    expect(requeued.id).not.toBe(firstBuild.id);
    const recovered = await backup.agent.claimAndRunOne();
    expect(recovered).toMatchObject({ runId: requeued.id, outcome: "completed", status: "pr_ready", verdict: "PASS" });

    // Offline worker wakes up and tries to report late artifacts/results for the expired lease.
    releaseOffline.resolve();
    const staleOutcome = await offlineAttempt;
    expect(staleOutcome).toMatchObject({ runId: firstBuild.id, outcome: "lease_lost", status: null });
    expect(existsSync(offlineWorktree)).toBe(false);
    await expect(offline.client.result(firstBuild.id, staleLeaseId, {
      resultId: "late-result-after-expiry",
      status: "pr_ready",
      verdict: "PASS",
      headSha: "b".repeat(40),
      baseSha,
      changed: ["src/app.ts"]
    })).rejects.toMatchObject({ status: 409, code: "stale_result" });
    // Neither the failed first run nor the succeeded requeued run was altered by the stale worker.
    expect(coordinator!.store.getRun(firstBuild.id)).toMatchObject({ status: "failed", error: "worker_lost" });
    expect(coordinator!.store.getRun(requeued.id)).toMatchObject({ status: "pr_ready", verdict: "PASS" });
  });

  it("resumes a valid lease across a live coordinator restart and fails an expired lease on startup", async () => {
    const port = coordinator!.port;
    const baseUrl = coordinator!.baseUrl;

    // 1. Valid lease survives a coordinator restart while the worker is mid-build.
    const builderEntered = deferred();
    const resumeBuilder = deferred();
    const sawUploadDisconnect = deferred();
    let restartActive = false;
    const workerFetch: typeof fetch = async (input, init) => {
      try {
        return await fetch(input, init);
      } catch (err) {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (restartActive && url.includes("/artifacts/diff")) {
          sawUploadDisconnect.resolve();
        }
        throw err;
      }
    };
    const worker = await enrolAgent(baseUrl, "worker-restart", defaultProviders(async (ctx) => {
      if (ctx.role === "builder") {
        ctx.onLog("stdout", "building before restart\n");
        builderEntered.resolve();
        await resumeBuilder.promise;
      }
    }), { worktreeRoot: path.join(tmpRoot, "wt-restart"), resultRetryDelayMs: 60, fetch: workerFetch });

    const card1 = await createCard(baseUrl, "Survive coordinator restart");
    const plan1 = (await request(baseUrl)
      .post(`/api/cards/${card1.id}/runs`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .send({ mode: "plan", remote: true, baseSha })
      .expect(202)).body.run;
    await worker.agent.claimAndRunOne();
    await request(baseUrl)
      .patch(`/api/cards/${card1.id}`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .send({ planApproval: "approved", planRunId: plan1.id })
      .expect(200);

    const build1 = (await request(baseUrl)
      .post(`/api/cards/${card1.id}/runs`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .send({ mode: "build", remote: true, baseSha })
      .expect(202)).body.run;

    const buildPromise = worker.agent.claimAndRunOne();
    await builderEntered.promise;

    // Shut down Coordinator 1 completely (HTTP server + SQLite store) while worker is mid-build.
    restartActive = true;
    await coordinator!.close();
    coordinator = null;

    // Let builder finish while coordinator is down, wait for diff upload to hit the outage,
    // then start Coordinator 2 on the exact same SQLite DB, runsDir, and port.
    resumeBuilder.resolve();
    await sawUploadDisconnect.promise;
    coordinator = await startCoordinator(port);

    const buildOutcome = await buildPromise;
    expect(buildOutcome).toMatchObject({ runId: build1.id, outcome: "completed", status: "pr_ready", verdict: "PASS" });
    expect(coordinator.store.getRun(build1.id)).toMatchObject({ status: "pr_ready", verdict: "PASS" });
    expect(JSON.stringify(coordinator.store.listRunEvents(build1.id))).toContain("building before restart");
    for (const artifact of ["plan", "diff", "verification", "verdict"] as const) {
      await request(baseUrl)
        .get(`/api/runs/${build1.id}/artifacts/${artifact}`)
        .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
        .expect(200);
    }

    // 2. Expired lease across restart is swept immediately on Coordinator 3 startup.
    const planEntered = deferred();
    const resumePlan = deferred();
    let expiredWorktree = "";
    const worker2 = await enrolAgent(baseUrl, "worker-expired-restart", defaultProviders(async (ctx) => {
      if (ctx.role === "planner") {
        expiredWorktree = ctx.cwd;
        planEntered.resolve();
        await resumePlan.promise;
      }
    }), { worktreeRoot: path.join(tmpRoot, "wt-expired"), controlPollMs: 0, progressFlushMs: 0, resultRetryDelayMs: 25 });

    const card2 = await createCard(baseUrl, "Expire across restart");
    const plan2 = (await request(baseUrl)
      .post(`/api/cards/${card2.id}/runs`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .send({ mode: "plan", remote: true, baseSha })
      .expect(202)).body.run;

    const expiredPromise = worker2.agent.claimAndRunOne();
    await planEntered.promise;

    // Lease lapses while coordinator is down (still active right before shutdown so startup sweep does the work).
    coordinator.store.extendLeases(worker2.creds.workerId, -1);
    expect(coordinator.store.getRun(plan2.id)?.status).toBe("planning");
    await coordinator.close();
    coordinator = null;

    coordinator = await startCoordinator(port);

    // Startup sweep already failed the expired run before any worker call arrived.
    expect(coordinator.store.getRun(plan2.id)).toMatchObject({ status: "failed", error: "worker_lost" });

    resumePlan.resolve();
    const expiredOutcome = await expiredPromise;
    expect(expiredOutcome).toMatchObject({ runId: plan2.id, outcome: "lease_lost", status: null });
    expect(existsSync(expiredWorktree)).toBe(false);
  });

  it("keeps the board usable when both workers are offline and drains queued runs when a worker returns", async () => {
    const baseUrl = coordinator!.baseUrl;
    const workerA = await enrolAgent(baseUrl, "worker-a", defaultProviders(), {
      worktreeRoot: path.join(tmpRoot, "wt-a")
    });
    const workerB = await enrolAgent(baseUrl, "worker-b", defaultProviders(), {
      worktreeRoot: path.join(tmpRoot, "wt-b")
    });
    await workerA.agent.heartbeat();
    await workerB.agent.heartbeat();

    // Both workers are now offline (not running or polling). Every board operation must keep working.
    const products = await request(baseUrl)
      .get("/api/products")
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .expect(200);
    expect(products.body.products).toHaveLength(1);

    const workers = await request(baseUrl)
      .get("/api/workers")
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .expect(200);
    expect(workers.body.workers).toHaveLength(2);

    const sync = await request(baseUrl)
      .post("/api/products/work/sync")
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .send({})
      .expect(200);
    expect(sync.body).toMatchObject({ source: "builtin", syncedAt: expect.any(String) });

    const card = await createCard(baseUrl, "Queue while offline");
    await request(baseUrl)
      .patch(`/api/cards/${card.id}`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .send({ column: "ready" })
      .expect(200);

    // Queue a remote plan run with both workers offline: stays queued, never falls back locally.
    const planRun = (await request(baseUrl)
      .post(`/api/cards/${card.id}/runs`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .send({ mode: "plan", remote: true, baseSha })
      .expect(202)).body.run;
    expect(planRun.status).toBe("queued");

    // Board reads and writes on another card continue working while the run waits.
    const otherCard = await createCard(baseUrl, "Second card while offline");
    const list = await request(baseUrl)
      .get("/api/products/work/cards")
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .expect(200);
    expect(list.body.cards.map((c: { id: string }) => c.id)).toEqual(expect.arrayContaining([card.id, otherCard.id]));
    expect(coordinator!.store.getRun(planRun.id)).toMatchObject({ status: "queued", error: null });

    // Worker A comes online and completes the queued plan run.
    const planOutcome = await workerA.agent.claimAndRunOne();
    expect(planOutcome).toMatchObject({ runId: planRun.id, outcome: "completed", status: "planned" });

    // With both workers offline again, human plan approval and build queueing still work.
    await request(baseUrl)
      .patch(`/api/cards/${card.id}`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .send({ planApproval: "approved", planRunId: planRun.id })
      .expect(200);
    const buildRun = (await request(baseUrl)
      .post(`/api/cards/${card.id}/runs`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .send({ mode: "build", remote: true, baseSha })
      .expect(202)).body.run;
    expect(buildRun.status).toBe("queued");

    // Worker B comes online and finishes the queued build.
    const buildOutcome = await workerB.agent.claimAndRunOne();
    expect(buildOutcome).toMatchObject({ runId: buildRun.id, outcome: "completed", status: "pr_ready", verdict: "PASS" });
  });

  it("recovers on a healthy worker after revoking a worker mid-run", async () => {
    const baseUrl = coordinator!.baseUrl;
    const started = deferred();
    const release = deferred();
    let revokedWorktree = "";

    const revoked = await enrolAgent(baseUrl, "worker-revoked", defaultProviders(async (ctx) => {
      if (ctx.role === "planner") {
        revokedWorktree = ctx.cwd;
        started.resolve();
        await release.promise;
      }
    }), { worktreeRoot: path.join(tmpRoot, "wt-revoked"), controlPollMs: 30 });
    const healthy = await enrolAgent(baseUrl, "worker-healthy", defaultProviders(), {
      worktreeRoot: path.join(tmpRoot, "wt-healthy")
    });

    const card = await createCard(baseUrl, "Revoke and recover");
    const firstPlan = (await request(baseUrl)
      .post(`/api/cards/${card.id}/runs`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .send({ mode: "plan", remote: true, baseSha })
      .expect(202)).body.run;

    const firstAttempt = revoked.agent.claimAndRunOne();
    await started.promise;

    await request(baseUrl)
      .post(`/api/workers/${revoked.creds.workerId}/revoke`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .send({})
      .expect(204);

    // Revoked worker's active run fails immediately as worker_lost and its token is rejected.
    const runAfterRevoke = await request(baseUrl)
      .get(`/api/runs/${firstPlan.id}`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .expect(200);
    expect(runAfterRevoke.body.run).toMatchObject({ status: "failed", error: "worker_lost" });

    release.resolve();
    const revokedOutcome = await firstAttempt;
    expect(revokedOutcome).toMatchObject({ runId: firstPlan.id, outcome: "lease_lost", status: null });
    expect(existsSync(revokedWorktree)).toBe(false);
    await expect(revoked.client.heartbeat(revoked.agent.capabilities())).rejects.toMatchObject({ status: 401 });

    // A fresh run for the same card is picked up and completed by the healthy worker.
    const retryPlan = (await request(baseUrl)
      .post(`/api/cards/${card.id}/runs`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .send({ mode: "plan", remote: true, baseSha })
      .expect(202)).body.run;
    const healthyOutcome = await healthy.agent.claimAndRunOne();
    expect(healthyOutcome).toMatchObject({ runId: retryPlan.id, outcome: "completed", status: "planned" });
  });
});
