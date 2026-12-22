import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
import { buildWorkerCapabilities, createWorkerAgent, executeAssignment, type WorkerRunOutcome } from "../../server/src/worker/agent.js";
import { createWorkerClient, enrolWorker, type WorkerClient } from "../../server/src/worker/client.js";

const ADMIN_TOKEN = "remote-coordinator-token-0123456789";
const FAKE_GH_SECRET = ["gh", "p_"].join("") + "workeragentsecret987654";
const FAKE_OPENAI_SECRET = "worker-openai-secret-value-12345";

function gitSync(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }
  }).trim();
}

function makeTempRepo(root: string): { checkout: string; baseSha: string } {
  const checkout = path.join(root, "repo");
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

let tmpRoot: string;
let repoCheckout: string;
let bareRemote: string;
let baseSha: string;
let store: ReturnType<typeof createStore>;
let server: Server;
let baseUrl: string;
let draftPrCalls: Array<{ branch: string; title: string; body: string }>;

beforeEach(async () => {
  tmpRoot = realpathSync(mkdtempSync(path.join(tmpdir(), "infinite-arms-worker-agent-")));
  ({ checkout: repoCheckout, baseSha } = makeTempRepo(tmpRoot));
  bareRemote = path.join(tmpRoot, "origin.git");
  gitSync(tmpRoot, ["init", "--bare", "-b", "main", bareRemote]);
  gitSync(repoCheckout, ["remote", "add", "origin", bareRemote]);
  gitSync(repoCheckout, ["push", "-u", "origin", "main"]);
  draftPrCalls = [];
  const configsDir = path.join(tmpRoot, "configs");
  const runsDir = path.join(tmpRoot, "runs");
  mkdirSync(configsDir, { recursive: true });
  mkdirSync(runsDir, { recursive: true });

  // Deliberately point coordinator manifest checkout at an absent path:
  // the coordinator must not need a local checkout or provider credentials for remote runs.
  const manifest = buildDefaultManifest({
    slug: "work",
    name: "Work",
    repo: "acme-org/work",
    checkout: path.join(tmpRoot, "absent-coordinator-checkout"),
    defaultBranch: "main"
  });
  manifest.rules.requirePlanApproval = true;
  manifest.rules.protected = [
    { glob: ".env*", action: "deny", reason: "Secrets are off limits." }
  ];
  manifest.verify = [
    { id: "unit", cwd: ".", when: ["src/**"], commands: ["node ./check.mjs"] }
  ];

  store = createStore(path.join(tmpRoot, "factory.sqlite"));
  store.upsertProduct(manifest);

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
  const liveGithub = createGithub(store, { mode: "live" });
  const github = {
    ...liveGithub,
    createDraftPr: async (_manifest: typeof manifest, input: { branch: string; title: string; body: string }) => {
      draftPrCalls.push(input);
      return { prUrl: `https://github.com/acme-org/work/pull/${100 + draftPrCalls.length}`, created: true };
    }
  };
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
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
  store.close();
  rmSync(tmpRoot, { recursive: true, force: true });
});

async function createCard(title = "Bump value to 2") {
  const res = await request(baseUrl)
    .post("/api/products/work/cards")
    .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
    .set("Idempotency-Key", `card-${title}-${Math.random()}`)
    .send({ title, body: "Change value from 1 to 2.", kind: "feature", paths: ["src/app.ts"] })
    .expect(201);
  return res.body.card as { id: string };
}

async function enrolAgent(
  name: string,
  providers: ProviderRegistry,
  opts: { env?: NodeJS.ProcessEnv; controlPollMs?: number; pollMs?: number; heartbeatMs?: number; onOutcome?: (o: WorkerRunOutcome) => void } = {}
) {
  const products = [{ slug: "work", checkout: repoCheckout, name: "Work", repo: "acme-org/work", baseRef: "main" }];
  const enrolment = await request(baseUrl)
    .post("/api/workers/enrolments")
    .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
    .send({})
    .expect(201);
  const caps = buildWorkerCapabilities({ providers, products, maxConcurrentRuns: 1 });
  const creds = await enrolWorker({ baseUrl }, enrolment.body.token, name, caps);
  const client = createWorkerClient({ baseUrl, env: opts.env }, creds.workerId, creds.token);
  const agent = createWorkerAgent({
    client,
    providers,
    products,
    env: opts.env,
    controlPollMs: opts.controlPollMs ?? 100,
    progressFlushMs: 20,
    heartbeatMs: opts.heartbeatMs ?? 100,
    pollMs: opts.pollMs ?? 50,
    onOutcome: opts.onOutcome
  });
  return { creds, client, agent };
}

describe("worker agent", () => {
  it("completes a full plan, approval, build, verify, and review cycle through a remote worker", async () => {
    const providers = makeProviders(async (ctx) => {
      if (ctx.role === "planner") {
        ctx.onLog("stdout", "Drafting plan...\n");
        return { ok: true, output: VALID_PLAN, exitCode: 0, provider: ctx.provider, model: ctx.model, authMode: "subscription" };
      }
      if (ctx.role === "builder") {
        ctx.onLog("stdout", "Editing src/app.ts...\n");
        writeFileSync(path.join(ctx.cwd, "src", "app.ts"), "export const value = 2;\n");
        return { ok: true, output: "Updated value to 2.", exitCode: 0, provider: ctx.provider, model: ctx.model, authMode: "subscription" };
      }
      ctx.onLog("stdout", "Reviewing diff...\n");
      return {
        ok: true,
        output: "- Looks clean and passes verification.\nVERDICT: PASS",
        exitCode: 0,
        provider: ctx.provider,
        model: ctx.model,
        authMode: "subscription"
      };
    });

    const { agent } = await enrolAgent("worker-full", providers);
    const card = await createCard();

    // 1. Plan run
    const planRun = (await request(baseUrl)
      .post(`/api/cards/${card.id}/runs`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .send({ mode: "plan", remote: true, baseSha })
      .expect(202)).body.run;

    const planOutcome = await agent.claimAndRunOne();
    expect(planOutcome).toMatchObject({ runId: planRun.id, outcome: "completed", status: "planned" });

    const planStored = store.getRun(planRun.id)!;
    expect(planStored.status).toBe("planned");
    expect(planStored.planDigest).toBeTruthy();
    expect(store.getCard(card.id)).toMatchObject({ planApproval: "pending", planRunId: planRun.id });
    const planArtifact = await request(baseUrl)
      .get(`/api/runs/${planRun.id}/artifacts/plan`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .expect(200);
    expect(planArtifact.text).toContain("Size: S");
    // Plan worktree and branch were cleaned up after planning.
    expect(gitSync(repoCheckout, ["branch", "--list", planRun.branch])).toBe("");

    // 2. Human approves the Plan Card on the coordinator.
    await request(baseUrl)
      .patch(`/api/cards/${card.id}`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .send({ planApproval: "approved", planRunId: planRun.id })
      .expect(200);

    // 3. Build + verify + review run
    const buildRun = (await request(baseUrl)
      .post(`/api/cards/${card.id}/runs`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .send({ mode: "build", remote: true, baseSha })
      .expect(202)).body.run;

    const buildOutcome = await agent.claimAndRunOne();
    expect(buildOutcome).toMatchObject({
      runId: buildRun.id,
      outcome: "completed",
      status: "pr_ready",
      verdict: "PASS"
    });
    expect(buildOutcome?.headSha).toBeTruthy();
    expect(buildOutcome?.headSha).not.toBe(baseSha);

    const buildStored = store.getRun(buildRun.id)!;
    expect(buildStored).toMatchObject({ status: "pr_ready", verdict: "PASS", baseSha, headSha: buildOutcome?.headSha });
    expect(store.getCard(card.id)).toMatchObject({ planApproval: "none", planRunId: null, latestVerdict: "PASS" });

    for (const artifact of ["plan", "diff", "verification", "verdict"] as const) {
      await request(baseUrl)
        .get(`/api/runs/${buildRun.id}/artifacts/${artifact}`)
        .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
        .expect(200);
    }
    expect(gitSync(repoCheckout, ["show", `${buildRun.branch}:src/app.ts`])).toContain("value = 2");
  });

  it("redacts secrets seeded in the worker environment and private host paths across all logs and artifacts", async () => {
    const fakeHome = "/Users/example-worker";
    const fakeWorkerToken = "worker-env-token-secret-123456";
    const workerEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: fakeHome,
      GITHUB_TOKEN: FAKE_GH_SECRET,
      OPENAI_API_KEY: FAKE_OPENAI_SECRET,
      INFINITE_ARMS_WORKER_TOKEN: fakeWorkerToken
    };
    const seenWorktrees: string[] = [];
    const providers = makeProviders(async (ctx) => {
      seenWorktrees.push(ctx.cwd);
      ctx.onLog("stdout", `leaked ${FAKE_GH_SECRET} ${FAKE_OPENAI_SECRET} ${fakeWorkerToken} in ${ctx.cwd} (${fakeHome}/.codex/config.toml)\n`);
      if (ctx.role === "planner") {
        return {
          ok: true,
          output: `${VALID_PLAN}\nNote: ${FAKE_GH_SECRET} ${FAKE_OPENAI_SECRET} ${fakeWorkerToken} ${ctx.cwd} ${fakeHome}/.codex/config.toml`,
          exitCode: 0,
          provider: ctx.provider,
          model: ctx.model,
          authMode: "subscription"
        };
      }
      if (ctx.role === "builder") {
        writeFileSync(path.join(ctx.cwd, "src", "app.ts"), "export const value = 2;\n");
        return {
          ok: true,
          output: `Built with ${FAKE_GH_SECRET} and ${FAKE_OPENAI_SECRET} at ${ctx.cwd}`,
          exitCode: 0,
          provider: ctx.provider,
          model: ctx.model,
          authMode: "subscription"
        };
      }
      return {
        ok: true,
        output: `Reviewed using ${FAKE_OPENAI_SECRET} from ${repoCheckout}\nVERDICT: PASS`,
        exitCode: 0,
        provider: ctx.provider,
        model: ctx.model,
        authMode: "subscription"
      };
    });

    const { agent, creds } = await enrolAgent("worker-redact", providers, { env: workerEnv });
    const card = await createCard("Redact secrets");

    const planRun = (await request(baseUrl)
      .post(`/api/cards/${card.id}/runs`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .send({ mode: "plan", remote: true, baseSha })
      .expect(202)).body.run;
    await agent.claimAndRunOne();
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
    await agent.claimAndRunOne();

    expect(seenWorktrees.length).toBeGreaterThan(0);
    for (const runId of [planRun.id, buildRun.id]) {
      const events = JSON.stringify(store.listRunEvents(runId));
      expect(events).not.toContain(FAKE_GH_SECRET);
      expect(events).not.toContain(FAKE_OPENAI_SECRET);
      expect(events).not.toContain(fakeWorkerToken);
      expect(events).not.toContain(creds.token);
      expect(events).not.toContain(fakeHome);
      expect(events).not.toContain(repoCheckout);
      for (const wt of seenWorktrees) expect(events).not.toContain(wt);
      expect(events).toContain("[redacted]");
      expect(events).toContain("<worktree>");
      expect(events).toContain("~/.codex/config.toml");
    }
    for (const [runId, name] of [
      [planRun.id, "plan"],
      [buildRun.id, "plan"],
      [buildRun.id, "diff"],
      [buildRun.id, "verification"],
      [buildRun.id, "verdict"]
    ] as const) {
      const res = await request(baseUrl)
        .get(`/api/runs/${runId}/artifacts/${name}`)
        .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
        .expect(200);
      expect(res.text).not.toContain(FAKE_GH_SECRET);
      expect(res.text).not.toContain(FAKE_OPENAI_SECRET);
      expect(res.text).not.toContain(fakeWorkerToken);
      expect(res.text).not.toContain(creds.token);
      expect(res.text).not.toContain(fakeHome);
      expect(res.text).not.toContain(repoCheckout);
      for (const wt of seenWorktrees) expect(res.text).not.toContain(wt);
    }
  });

  it("reports base_unavailable when the pinned base revision is missing locally", async () => {
    const providers = makeProviders(async () => {
      throw new Error("provider must not run when base is missing");
    });
    const { agent } = await enrolAgent("worker-missing-base", providers);
    const card = await createCard("Missing base");
    const missingSha = "a".repeat(40);
    const run = (await request(baseUrl)
      .post(`/api/cards/${card.id}/runs`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .send({ mode: "plan", remote: true, baseSha: missingSha })
      .expect(202)).body.run;

    const outcome = await agent.claimAndRunOne();
    expect(outcome).toMatchObject({ runId: run.id, outcome: "completed", status: "failed", error: "base_unavailable" });
    expect(store.getRun(run.id)).toMatchObject({ status: "failed", error: "base_unavailable" });
  });

  it("blocks protected path edits, read-only mutations, and failed critic verdicts", async () => {
    let scenario: "ro-mutate" | "protected" | "fail-verdict" = "ro-mutate";
    const providers = makeProviders(async (ctx) => {
      if (ctx.role === "planner") {
        if (scenario === "ro-mutate") {
          writeFileSync(path.join(ctx.cwd, "src", "app.ts"), "export const value = 999;\n");
        }
        return { ok: true, output: VALID_PLAN, exitCode: 0, provider: ctx.provider, model: ctx.model, authMode: "subscription" };
      }
      if (ctx.role === "builder") {
        if (scenario === "protected") {
          writeFileSync(path.join(ctx.cwd, ".env.local"), "SECRET=1\n");
        } else {
          writeFileSync(path.join(ctx.cwd, "src", "app.ts"), "export const value = 2;\n");
        }
        return { ok: true, output: "Done.", exitCode: 0, provider: ctx.provider, model: ctx.model, authMode: "subscription" };
      }
      return {
        ok: true,
        output: "- HIGH: missing edge case\nVERDICT: FAIL",
        exitCode: 0,
        provider: ctx.provider,
        model: ctx.model,
        authMode: "subscription"
      };
    });
    const { agent } = await enrolAgent("worker-guardrails", providers);

    // 1. Read-only planner mutating worktree is blocked.
    const c1 = await createCard("RO mutation");
    const r1 = (await request(baseUrl)
      .post(`/api/cards/${c1.id}/runs`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .send({ mode: "plan", remote: true, baseSha })
      .expect(202)).body.run;
    const o1 = await agent.claimAndRunOne();
    expect(o1).toMatchObject({ status: "blocked" });
    expect(store.getRun(r1.id)?.error).toContain("modified the worktree");

    // 2. Plan, approve, then builder touches protected `.env.local` -> blocked before commit.
    scenario = "protected";
    const c2 = await createCard("Protected edit");
    const p2 = (await request(baseUrl)
      .post(`/api/cards/${c2.id}/runs`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .send({ mode: "plan", remote: true, baseSha })
      .expect(202)).body.run;
    await agent.claimAndRunOne();
    await request(baseUrl)
      .patch(`/api/cards/${c2.id}`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .send({ planApproval: "approved", planRunId: p2.id })
      .expect(200);
    const b2 = (await request(baseUrl)
      .post(`/api/cards/${c2.id}/runs`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .send({ mode: "build", remote: true, baseSha })
      .expect(202)).body.run;
    const o2 = await agent.claimAndRunOne();
    expect(o2).toMatchObject({ status: "blocked" });
    expect(store.getRun(b2.id)?.error).toContain(".env.local");

    // 3. Re-approve and build cleanly, but reviewer returns VERDICT: FAIL -> failed.
    scenario = "fail-verdict";
    await request(baseUrl)
      .patch(`/api/cards/${c2.id}`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .send({ planApproval: "approved", planRunId: p2.id })
      .expect(200);
    const b3 = (await request(baseUrl)
      .post(`/api/cards/${c2.id}/runs`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .send({ mode: "build", remote: true, baseSha })
      .expect(202)).body.run;
    const o3 = await agent.claimAndRunOne();
    expect(o3).toMatchObject({ status: "failed", verdict: "FAIL" });
    expect(store.getRun(b3.id)).toMatchObject({ status: "failed", verdict: "FAIL" });
  });

  it("aborts an in-flight build run on coordinator cancellation and removes its worktree", async () => {
    let worktreeSeen = "";
    let startedResolve!: () => void;
    const started = new Promise<void>((resolve) => { startedResolve = resolve; });

    const providers = makeProviders(async (ctx) => {
      if (ctx.role === "planner") {
        return { ok: true, output: VALID_PLAN, exitCode: 0, provider: ctx.provider, model: ctx.model, authMode: "subscription" };
      }
      worktreeSeen = ctx.cwd;
      writeFileSync(path.join(ctx.cwd, "src", "app.ts"), "export const value = 2;\n");
      startedResolve();
      await new Promise<void>((resolve) => {
        if (ctx.signal.aborted) return resolve();
        ctx.signal.addEventListener("abort", () => resolve(), { once: true });
      });
      return { ok: false, output: "aborted", exitCode: 130, provider: ctx.provider, model: ctx.model, authMode: "subscription" };
    });

    const { agent } = await enrolAgent("worker-cancel", providers, { controlPollMs: 40 });
    const card = await createCard("Cancel mid-build");
    const planRun = (await request(baseUrl)
      .post(`/api/cards/${card.id}/runs`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .send({ mode: "plan", remote: true, baseSha })
      .expect(202)).body.run;
    await agent.claimAndRunOne();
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

    const running = agent.claimAndRunOne();
    await started;
    await request(baseUrl)
      .post(`/api/runs/${buildRun.id}/cancel`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .send({})
      .expect(202);

    const outcome = await running;
    expect(outcome).toMatchObject({ runId: buildRun.id, outcome: "cancelled", status: "failed", error: "cancelled" });
    expect(store.getRun(buildRun.id)).toMatchObject({ status: "failed", error: "cancelled" });
    expect(existsSync(worktreeSeen)).toBe(false);
    expect(gitSync(repoCheckout, ["branch", "--list", buildRun.branch])).toBe("");
  });

  it("discards build worktree and stops cleanly when revoked mid-run", async () => {
    let worktreeSeen = "";
    let startedResolve!: () => void;
    const started = new Promise<void>((resolve) => { startedResolve = resolve; });

    const providers = makeProviders(async (ctx) => {
      if (ctx.role === "planner") {
        return { ok: true, output: VALID_PLAN, exitCode: 0, provider: ctx.provider, model: ctx.model, authMode: "subscription" };
      }
      worktreeSeen = ctx.cwd;
      writeFileSync(path.join(ctx.cwd, "src", "app.ts"), "export const value = 2;\n");
      startedResolve();
      await new Promise<void>((resolve) => {
        if (ctx.signal.aborted) return resolve();
        ctx.signal.addEventListener("abort", () => resolve(), { once: true });
      });
      return { ok: false, output: "aborted", exitCode: 1, provider: ctx.provider, model: ctx.model, authMode: "subscription" };
    });

    const outcomes: WorkerRunOutcome[] = [];
    const { creds, agent } = await enrolAgent("worker-revoke", providers, {
      controlPollMs: 40,
      heartbeatMs: 40,
      pollMs: 40,
      onOutcome: (o) => outcomes.push(o)
    });
    const card = await createCard("Revoke mid-build");
    const planRun = (await request(baseUrl)
      .post(`/api/cards/${card.id}/runs`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .send({ mode: "plan", remote: true, baseSha })
      .expect(202)).body.run;
    await agent.claimAndRunOne();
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

    const loop = agent.start();
    await started;
    await request(baseUrl)
      .post(`/api/workers/${creds.workerId}/revoke`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .send({})
      .expect(204);

    await loop.done;
    expect(outcomes.at(-1)).toEqual({ runId: buildRun.id, outcome: "lease_lost", status: null });
    expect(store.getRun(buildRun.id)).toMatchObject({ status: "failed", error: "worker_lost" });
    expect(existsSync(worktreeSeen)).toBe(false);
    expect(gitSync(repoCheckout, ["branch", "--list", buildRun.branch])).toBe("");
  });

  it("local stop() cleans up the worktree without falsely marking the run as coordinator-cancelled", async () => {
    let worktreeSeen = "";
    let startedResolve!: () => void;
    const started = new Promise<void>((resolve) => { startedResolve = resolve; });

    const providers = makeProviders(async (ctx) => {
      if (ctx.role === "planner") {
        return { ok: true, output: VALID_PLAN, exitCode: 0, provider: ctx.provider, model: ctx.model, authMode: "subscription" };
      }
      worktreeSeen = ctx.cwd;
      writeFileSync(path.join(ctx.cwd, "src", "app.ts"), "export const value = 2;\n");
      startedResolve();
      await new Promise<void>((resolve) => {
        if (ctx.signal.aborted) return resolve();
        ctx.signal.addEventListener("abort", () => resolve(), { once: true });
      });
      return { ok: false, output: "aborted", exitCode: 1, provider: ctx.provider, model: ctx.model, authMode: "subscription" };
    });

    const outcomes: WorkerRunOutcome[] = [];
    const { agent } = await enrolAgent("worker-shutdown", providers, {
      controlPollMs: 40,
      heartbeatMs: 200,
      pollMs: 40,
      onOutcome: (o) => outcomes.push(o)
    });
    const card = await createCard("Local stop");
    const planRun = (await request(baseUrl)
      .post(`/api/cards/${card.id}/runs`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .send({ mode: "plan", remote: true, baseSha })
      .expect(202)).body.run;
    await agent.claimAndRunOne();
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

    const loop = agent.start();
    await started;
    await loop.stop();

    expect(outcomes.at(-1)).toEqual({ runId: buildRun.id, outcome: "aborted", status: null });
    // Coordinator must NOT see `cancelled`; the run remains leased until lease expiry marks it worker_lost.
    expect(store.getRun(buildRun.id)?.error).not.toBe("cancelled");
    expect(existsSync(worktreeSeen)).toBe(false);
    expect(gitSync(repoCheckout, ["branch", "--list", buildRun.branch])).toBe("");
  });

  it("blocks oversized Size: L plans in full mode without plan approval before building", async () => {
    const product = store.getProduct("work")!.manifest;
    store.upsertProduct({
      ...product,
      rules: { ...product.rules, requirePlanApproval: false, maxPlanSize: "M" }
    });
    let builderInvoked = false;
    const largePlan = VALID_PLAN.replace("Size: S", "Size: L");
    const providers = makeProviders(async (ctx) => {
      if (ctx.role === "planner") {
        return { ok: true, output: largePlan, exitCode: 0, provider: ctx.provider, model: ctx.model, authMode: "subscription" };
      }
      builderInvoked = true;
      return { ok: true, output: "should not build", exitCode: 0, provider: ctx.provider, model: ctx.model, authMode: "subscription" };
    });

    const { agent } = await enrolAgent("worker-size-gate", providers);
    const card = await createCard("Oversized full run");
    const run = (await request(baseUrl)
      .post(`/api/cards/${card.id}/runs`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .send({ mode: "full", remote: true, baseSha })
      .expect(202)).body.run;

    const outcome = await agent.claimAndRunOne();
    expect(builderInvoked).toBe(false);
    expect(outcome).toMatchObject({ runId: run.id, outcome: "completed", status: "blocked" });
    expect(store.getRun(run.id)).toMatchObject({ status: "blocked" });
    expect(store.getRun(run.id)?.planDigest).toBeTruthy();
  });

  it("preserves phase status across timeout-on-accept progress blips and never overwrites pr_ready on result failure", async () => {
    const product = store.getProduct("work")!.manifest;
    store.upsertProduct({
      ...product,
      rules: { ...product.rules, requirePlanApproval: false }
    });
    const providers = makeProviders(async (ctx) => {
      if (ctx.role === "planner") {
        ctx.onLog("stdout", "planning log\n");
        return { ok: true, output: VALID_PLAN, exitCode: 0, provider: ctx.provider, model: ctx.model, authMode: "subscription" };
      }
      if (ctx.role === "builder") {
        writeFileSync(path.join(ctx.cwd, "src", "app.ts"), "export const value = 2;\n");
        return { ok: true, output: "built", exitCode: 0, provider: ctx.provider, model: ctx.model, authMode: "subscription" };
      }
      return { ok: true, output: "VERDICT: PASS", exitCode: 0, provider: ctx.provider, model: ctx.model, authMode: "subscription" };
    });

    const { client } = await enrolAgent("worker-resilient", providers);
    const card = await createCard("Resilient reporting");
    const run = (await request(baseUrl)
      .post(`/api/cards/${card.id}/runs`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .send({ mode: "full", remote: true, baseSha })
      .expect(202)).body.run;

    const assignment = (await client.claim())!;
    let droppedFirstProgress = false;
    const seenResultIds = new Set<string>();
    const seenResultStatuses: string[] = [];
    let resultAttempts = 0;

    // Simulate: (1) first progress accepted on server, then response drops;
    // (2) first result call fails with network error, second succeeds with the same resultId.
    const flakyClient: WorkerClient = {
      ...client,
      progress: async (runId, leaseId, seq, events, status) => {
        const res = await client.progress(runId, leaseId, seq, events, status);
        if (!droppedFirstProgress) {
          droppedFirstProgress = true;
          throw new Error("simulated socket timeout after server accept");
        }
        return res;
      },
      result: async (runId, leaseId, payload) => {
        seenResultIds.add(payload.resultId);
        seenResultStatuses.push(payload.status);
        resultAttempts += 1;
        if (resultAttempts === 1) throw new Error("transient disconnect");
        return client.result(runId, leaseId, payload);
      }
    };

    const outcome = await executeAssignment({
      client: flakyClient,
      assignment,
      product: { slug: "work", checkout: repoCheckout, name: "Work", repo: "acme-org/work", baseRef: "main" },
      providers,
      progressFlushMs: 10,
      controlPollMs: 100,
      resultRetryDelayMs: 10
    });

    expect(outcome).toMatchObject({ runId: run.id, outcome: "completed", status: "pr_ready", verdict: "PASS" });
    expect(seenResultIds.size).toBe(1);
    expect(seenResultStatuses).toEqual(["pr_ready", "pr_ready"]);
    const phases = store.listRunEvents(run.id).filter((e) => e.event === "phase").map((e) => e.data.status);
    expect(phases).toContain("building");
    expect(phases).toContain("verifying");
    expect(phases).toContain("reviewing");
    expect(store.getRun(run.id)).toMatchObject({ status: "pr_ready", verdict: "PASS" });
  });

  it("polls, resolves baseSha from defaultBranch when omitted, and stops cleanly", async () => {
    const providers = makeProviders(async (ctx) => ({
      ok: true,
      output: VALID_PLAN,
      exitCode: 0,
      provider: ctx.provider,
      model: ctx.model,
      authMode: "subscription"
    }));
    let settledResolve!: (outcome: WorkerRunOutcome) => void;
    const settled = new Promise<WorkerRunOutcome>((resolve) => { settledResolve = resolve; });

    const { agent } = await enrolAgent("worker-loop", providers, {
      pollMs: 30,
      heartbeatMs: 100,
      onOutcome: (o) => settledResolve(o)
    });
    const loop = agent.start();
    try {
      const card = await createCard("Loop auto-claim");
      // Omit baseSha: worker resolves it from local defaultBranch ("main") and reports it back.
      const run = (await request(baseUrl)
        .post(`/api/cards/${card.id}/runs`)
        .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
        .send({ mode: "plan", remote: true })
        .expect(202)).body.run;

      const outcome = await settled;
      expect(outcome).toMatchObject({ runId: run.id, outcome: "completed", status: "planned" });
      expect(store.getRun(run.id)).toMatchObject({ status: "planned", baseSha });
      expect(readFileSync(path.join(repoCheckout, "src", "app.ts"), "utf8")).toContain("value = 1");
    } finally {
      await loop.stop();
    }
  });

  it("pushes only the assigned branch when publishPr is enabled with dryRun: false and uploads pr_preview", async () => {
    const providers = makeProviders(async (ctx) => {
      if (ctx.role === "planner") {
        return { ok: true, output: VALID_PLAN, exitCode: 0, provider: ctx.provider, model: ctx.model, authMode: "subscription" };
      }
      if (ctx.role === "builder") {
        writeFileSync(path.join(ctx.cwd, "src", "app.ts"), "export const value = 2;\n");
        return { ok: true, output: "Updated value to 2.", exitCode: 0, provider: ctx.provider, model: ctx.model, authMode: "subscription" };
      }
      return { ok: true, output: "Looks good.\nVERDICT: PASS\n", exitCode: 0, provider: ctx.provider, model: ctx.model, authMode: "subscription" };
    });

    const { agent } = await enrolAgent("worker-push", providers);

    // Dry run with publishPr: true must never push, still uploads pr_preview, and moves card to in_review.
    const dryCard = await createCard("Dry run preview");
    const dryPlan = (await request(baseUrl)
      .post(`/api/cards/${dryCard.id}/runs`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .send({ mode: "plan", remote: true, baseSha })
      .expect(202)).body.run;
    await agent.claimAndRunOne();
    await request(baseUrl)
      .patch(`/api/cards/${dryCard.id}`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .send({ planApproval: "approved", planRunId: dryPlan.id })
      .expect(200);
    const dryBuild = (await request(baseUrl)
      .post(`/api/cards/${dryCard.id}/runs`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .send({ mode: "build", remote: true, dryRun: true, publishPr: true, baseSha })
      .expect(202)).body.run;
    const dryOutcome = await agent.claimAndRunOne();
    expect(dryOutcome).toMatchObject({ runId: dryBuild.id, outcome: "completed", status: "pr_ready", verdict: "PASS", branchPushed: false });
    expect(gitSync(bareRemote, ["branch", "--list", dryBuild.branch])).toBe("");
    expect(draftPrCalls).toHaveLength(0);
    const dryPreview = await request(baseUrl)
      .get(`/api/runs/${dryBuild.id}/artifacts/pr_preview`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .expect(200);
    expect(dryPreview.text).toContain("Not published: dry run");

    // Live publishPr: true + dryRun: false pushes the reviewed headSha and coordinator opens one Draft PR.
    const liveCard = await createCard("Publish branch live");
    const livePlan = (await request(baseUrl)
      .post(`/api/cards/${liveCard.id}/runs`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .send({ mode: "plan", remote: true, baseSha })
      .expect(202)).body.run;
    await agent.claimAndRunOne();
    await request(baseUrl)
      .patch(`/api/cards/${liveCard.id}`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .send({ planApproval: "approved", planRunId: livePlan.id })
      .expect(200);
    const liveBuild = (await request(baseUrl)
      .post(`/api/cards/${liveCard.id}/runs`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .send({ mode: "build", remote: true, dryRun: false, publishPr: true, baseSha })
      .expect(202)).body.run;
    const liveOutcome = await agent.claimAndRunOne();
    expect(liveOutcome).toMatchObject({
      runId: liveBuild.id, outcome: "completed", status: "pr_ready", verdict: "PASS", branchPushed: true
    });
    expect(gitSync(bareRemote, ["rev-parse", `refs/heads/${liveBuild.branch}`])).toBe(liveOutcome?.headSha);
    expect(draftPrCalls).toHaveLength(1);
    expect(draftPrCalls[0]?.branch).toBe(liveBuild.branch);
    expect(store.getRun(liveBuild.id)).toMatchObject({
      status: "pr_ready",
      branchPushed: true,
      prUrl: "https://github.com/acme-org/work/pull/101"
    });
    expect(store.getCard(liveCard.id)).toMatchObject({
      column: "in_review",
      prUrl: "https://github.com/acme-org/work/pull/101"
    });
    const livePreview = await request(baseUrl)
      .get(`/api/runs/${liveBuild.id}/artifacts/pr_preview`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .expect(200);
    expect(livePreview.text).toContain(`Branch pushed to origin: ${liveBuild.branch}`);
  });

  it("fails the run and never opens a PR when git push fails or the critic rejects", async () => {
    let failVerdict = true;
    const providers = makeProviders(async (ctx) => {
      if (ctx.role === "planner") {
        return { ok: true, output: VALID_PLAN, exitCode: 0, provider: ctx.provider, model: ctx.model, authMode: "subscription" };
      }
      if (ctx.role === "builder") {
        writeFileSync(path.join(ctx.cwd, "src", "app.ts"), "export const value = 2;\n");
        return { ok: true, output: "Updated value to 2.", exitCode: 0, provider: ctx.provider, model: ctx.model, authMode: "subscription" };
      }
      return {
        ok: true,
        output: failVerdict ? "Needs changes.\nVERDICT: FAIL\n" : "Clean.\nVERDICT: PASS\n",
        exitCode: 0, provider: ctx.provider, model: ctx.model, authMode: "subscription"
      };
    });

    const { agent } = await enrolAgent("worker-push-fail", providers);

    // 1. Critic FAIL never pushes even with publishPr: true, dryRun: false.
    const failCard = await createCard("Critic fail no push");
    const failPlan = (await request(baseUrl)
      .post(`/api/cards/${failCard.id}/runs`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .send({ mode: "plan", remote: true, baseSha })
      .expect(202)).body.run;
    await agent.claimAndRunOne();
    await request(baseUrl)
      .patch(`/api/cards/${failCard.id}`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .send({ planApproval: "approved", planRunId: failPlan.id })
      .expect(200);
    const failBuild = (await request(baseUrl)
      .post(`/api/cards/${failCard.id}/runs`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .send({ mode: "build", remote: true, dryRun: false, publishPr: true, baseSha })
      .expect(202)).body.run;
    const failOutcome = await agent.claimAndRunOne();
    expect(failOutcome).toMatchObject({ runId: failBuild.id, outcome: "completed", status: "failed", verdict: "FAIL", branchPushed: false });
    expect(gitSync(bareRemote, ["branch", "--list", failBuild.branch])).toBe("");
    expect(draftPrCalls).toHaveLength(0);

    // 2. Broken git remote causes push failure and fails the run cleanly without reporting pr_ready.
    failVerdict = false;
    gitSync(repoCheckout, ["remote", "set-url", "origin", path.join(tmpRoot, "missing-origin.git")]);
    const pushErrCard = await createCard("Broken remote push");
    const pushErrPlan = (await request(baseUrl)
      .post(`/api/cards/${pushErrCard.id}/runs`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .send({ mode: "plan", remote: true, baseSha })
      .expect(202)).body.run;
    await agent.claimAndRunOne();
    await request(baseUrl)
      .patch(`/api/cards/${pushErrCard.id}`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .send({ planApproval: "approved", planRunId: pushErrPlan.id })
      .expect(200);
    const pushErrBuild = (await request(baseUrl)
      .post(`/api/cards/${pushErrCard.id}/runs`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .send({ mode: "build", remote: true, dryRun: false, publishPr: true, baseSha })
      .expect(202)).body.run;
    const pushErrOutcome = await agent.claimAndRunOne();
    expect(pushErrOutcome).toMatchObject({ runId: pushErrBuild.id, outcome: "completed", status: "failed", branchPushed: false });
    expect(pushErrOutcome?.error).toContain("Push failed:");
    expect(store.getRun(pushErrBuild.id)).toMatchObject({ status: "failed", prUrl: null });
    expect(draftPrCalls).toHaveLength(0);
    const errPreview = await request(baseUrl)
      .get(`/api/runs/${pushErrBuild.id}/artifacts/pr_preview`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .expect(200);
    expect(errPreview.text).toContain("Push failed:");
  });
});
