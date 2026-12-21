import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ProviderRegistry, ProviderRunContext } from "../../server/src/contracts.js";
import { createOrchestrator } from "../../server/src/orchestrator/run.js";
import { createProviders } from "../../server/src/providers/registry.js";
import { createStore } from "../../server/src/store/db.js";
import { fakeGithub, loadConfig, makeCard } from "./fakes.js";

const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

function fixture() {
  const runsDir = mkdtempSync(path.join(os.tmpdir(), "arms-runs-"));
  cleanup.push(() => rmSync(runsDir, { recursive: true, force: true }));
  const open = () => {
    const db = createStore(path.join(runsDir, "test.sqlite"));
    cleanup.push(db.close);
    return db;
  };
  const store = open();
  const manifest = loadConfig("acme-storefront");
  store.upsertProduct(manifest);
  const { id } = store.createCard(makeCard());
  const github = fakeGithub("demo");
  const calls: ProviderRunContext[] = [];
  const providers: ProviderRegistry = {
    ...createProviders({ PATH: "" }),
    async run(ctx) {
      calls.push(ctx);
      const output = ctx.role === "reviewer" ? "VERDICT: PASS" : `${ctx.role} output ${calls.length}`;
      return { ok: true, output, exitCode: 0, provider: ctx.provider, model: null, authMode: "demo" };
    }
  };
  const orchestrator = createOrchestrator({ store, github, providers, runsDir });
  const run = async (mode: "plan" | "build" | "full") => {
    const started = await orchestrator.startRun(id, { mode });
    return (await orchestrator.waitForRun(started.id))!;
  };
  return { id, open, store, run, orchestrator, github, providers, calls, runsDir };
}

describe("plan identity and run ownership (SQLite)", () => {
  it("queues an opt-in remote run for a worker without executing it locally", async () => {
    const { id, store, orchestrator, calls } = fixture();
    const started = await orchestrator.startRun(id, { mode: "plan", remote: true });
    expect(started).toMatchObject({ status: "queued" });
    expect(store.getRunLease(started.id)).toMatchObject({ remote: true, workerId: null, leaseId: null });
    expect(await orchestrator.waitForRun(started.id)).toMatchObject({ status: "queued" });
    expect(orchestrator.cancelRun(started.id)).toBe(false);
    expect(store.requestRunCancel(started.id)).toBe("cancelled");
    expect(calls).toEqual([]);
  });

  it("keeps waiting remote runs alive past local stale timeouts and sweeps expired leases on requeue", async () => {
    const { id, store, github, providers, runsDir } = fixture();
    const shortStale = createOrchestrator({
      store, github, providers, runsDir, env: { FACTORY_STALE_RUN_MS: "1" }
    });
    const queued = await shortStale.startRun(id, { mode: "plan", remote: true });
    await new Promise((resolve) => setTimeout(resolve, 15));
    await expect(shortStale.startRun(id, { mode: "plan", remote: true })).rejects.toMatchObject({
      code: "run_in_progress", status: 409
    });
    expect(store.getRun(queued.id)?.status).toBe("queued");

    store.createWorkerEnrolment("enrol-1", "9999-01-01T00:00:00Z");
    store.enrolWorker("enrol-1", {
      id: "worker-1", name: "worker-1", enrolledAt: new Date().toISOString(), lastHeartbeatAt: null, revokedAt: null,
      capabilities: {
        protocol: 1, roles: ["planner"], providers: [{ provider: "demo", ready: true }],
        products: [{ slug: "acme-storefront", checkoutPresent: true }], capacity: { maxConcurrentRuns: 1 }
      }
    }, "a".repeat(64));
    expect(store.claimRun("worker-1", 90)).toMatchObject({ workerId: "worker-1", run: { id: queued.id } });
    store.extendLeases("worker-1", -1);

    const requeued = await shortStale.startRun(id, { mode: "plan", remote: true });
    expect(requeued.id).not.toBe(queued.id);
    expect(requeued.status).toBe("queued");
    expect(store.getRun(queued.id)).toMatchObject({ status: "failed", error: "worker_lost" });
    expect(store.listRunEvents(queued.id).at(-1)).toMatchObject({ event: "done", data: { status: "failed", error: "worker_lost" } });
  });

  it("offers a too-large plan for splitting even though its run halts as blocked", async () => {
    const { id, store, orchestrator, providers } = fixture();
    const large = "## Plain-English Summary\n\nSize: L\n\n## Suggested split\n- One | Size: S | Paths: a/** | Check: ok\n";
    providers.run = async (ctx) => ({ ok: true, output: large, exitCode: 0, provider: ctx.provider, model: null, authMode: "demo" });
    const started = await orchestrator.startRun(id, { mode: "plan" });
    expect(await orchestrator.waitForRun(started.id)).toMatchObject({ status: "blocked" });
    const card = store.getCard(id)!;
    expect(orchestrator.pendingPlanForCard!(card)).toBeNull();
    expect(orchestrator.splittablePlanForCard!(card)).toContain("## Suggested split");
  });

  describe("size exception", () => {
    const large = "## Plain-English Summary\n\nSize: L\n\n## Suggested split\n- One | Size: S | Paths: a/** | Check: ok\n";
    async function blockedLargePlan() {
      const f = fixture();
      const roles: string[] = [];
      f.providers.run = async (ctx) => {
        roles.push(ctx.role);
        const output = ctx.role === "planner" ? large : ctx.role === "reviewer" ? "VERDICT: PASS" : `${ctx.role} output`;
        return { ok: true, output, exitCode: 0, provider: ctx.provider, model: null, authMode: "demo" };
      };
      const plan = await f.run("plan");
      expect(plan).toMatchObject({ status: "blocked" });
      const grant = () => f.store.updateCard(f.id, {
        planApproval: "approved", planRunId: plan.id,
        sizeException: { planRunId: plan.id, grantedBy: "Dan", grantedAt: "2026-12-21T00:00:00.000Z" }
      })!;
      return { ...f, plan, roles, grant };
    }

    it("offers the exact blocked plan revision and keeps it blocked without an exception", async () => {
      const { id, store, run, plan, orchestrator, roles } = await blockedLargePlan();
      expect(orchestrator.sizeExceptionPlanForCard!(store.getCard(id)!)).toEqual({ runId: plan.id, markdown: expect.stringContaining("Size: L") });
      store.updateCard(id, { planApproval: "approved", planRunId: plan.id });
      expect(await run("build")).toMatchObject({ status: "blocked" });
      expect(roles).toEqual(["planner"]);
    });

    it("lets the covered plan build, then clears the exception when the PR is ready", async () => {
      const { id, store, run, grant, roles } = await blockedLargePlan();
      grant();
      expect(await run("build")).toMatchObject({ status: "pr_ready" });
      expect(roles).toEqual(["planner", "builder", "reviewer"]);
      expect(store.getCard(id)).toMatchObject({ sizeException: null, planApproval: "none", planRunId: null });
    });

    it("keeps the exception across a failed build so a retry stays covered", async () => {
      const { id, store, run, grant, providers } = await blockedLargePlan();
      grant();
      const ok = providers.run;
      providers.run = async (ctx) => ctx.role === "builder"
        ? { ok: false, output: "boom", exitCode: 1, provider: ctx.provider, model: null, authMode: "demo" } : ok(ctx);
      expect(await run("build")).toMatchObject({ status: "failed" });
      expect(store.getCard(id)).toMatchObject({ planApproval: "pending", sizeException: { grantedBy: "Dan" } });
      providers.run = ok;
      store.updateCard(id, { planApproval: "approved" });
      expect(await run("build")).toMatchObject({ status: "pr_ready", error: null });
    });

    it.each([{ paths: ["new.ts"] }, { body: "changed" }, { kind: "feature" as const }])("clears it when card scope changes (%j)", async patch => {
      const { id, store, run, grant } = await blockedLargePlan();
      grant();
      expect(store.updateCard(id, patch)).toMatchObject({ sizeException: null, planApproval: "none", planRunId: null });
      expect(await run("build")).toMatchObject({ status: "blocked" });
    });

    it("does not cover a newer plan revision", async () => {
      const { id, store, run, grant } = await blockedLargePlan();
      grant();
      const newer = await run("plan");
      expect(newer.status).toBe("blocked");
      expect(store.getCard(id)?.sizeException).toBeNull();
      store.updateCard(id, { planApproval: "approved", planRunId: newer.id });
      expect(await run("build")).toMatchObject({ status: "blocked" });
    });

    it("does not lift the independent-review gate", async () => {
      const { id, store, run, grant } = await blockedLargePlan();
      grant();
      const route = store.getCard(id)!.route;
      store.updateCard(id, { route: { ...route, reviewer: route.builder } });
      expect(await run("build")).toMatchObject({ status: "blocked", error: expect.stringContaining("independent review") });
    });
  });

  it.each(["missing", "modified"])("rejects a %s approved plan without falling back to an older artifact", async kind => {
    const { id, store, run, orchestrator, calls, runsDir } = fixture();
    await run("plan");
    const latest = await run("plan");
    const card = store.updateCard(id, { planApproval: "approved" })!;
    expect(card.planRunId).toBe(latest.id);
    expect(orchestrator.isPlanCurrent!(card)).toBe(true);
    const file = path.join(runsDir, latest.id, "plan.md");
    if (kind === "modified") writeFileSync(file, "another plan");
    else rmSync(file);
    expect(orchestrator.isPlanCurrent!(card)).toBe(false);
    expect(await run("build")).toMatchObject({ status: "blocked", error: expect.stringContaining("missing or changed") });
    expect(store.getCard(id)).toMatchObject({ planApproval: "none", planRunId: null });
    expect(calls.map(c => c.role)).toEqual(["planner", "planner"]);
  });

  it("persists the approval across restarts and uses it only once", async () => {
    const { id, store, run, github, providers, runsDir, open, calls } = fixture();
    const plan = await run("plan");
    store.updateCard(id, { planApproval: "approved", priority: "high" });
    const other = createOrchestrator({ store: open(), github, providers, runsDir });
    const started = await other.startRun(id, { mode: "build" });
    expect(await other.waitForRun(started.id)).toMatchObject({ status: "pr_ready" });
    expect(other.readArtifact(started.id, "plan")).toEqual(other.readArtifact(plan.id, "plan"));
    expect(calls.map(c => c.role)).toEqual(["planner", "builder", "reviewer"]);
    expect(await run("build")).toMatchObject({ status: "blocked" });
  });

  it("invalidates the approval on a scope change, even outside HTTP", async () => {
    const { id, store, run } = fixture();
    for (const patch of [{ paths: ["new.ts"] }, { kind: "feature" as const }, { body: "changed" }]) {
      await run("plan");
      store.updateCard(id, { planApproval: "approved" });
      expect(store.updateCard(id, patch)).toMatchObject({ planApproval: "none", planRunId: null });
      expect(await run("build")).toMatchObject({ status: "blocked" });
    }
  });

  it("does not reinstate a pending plan when the request changed under a failed builder", async () => {
    const { id, store, run, providers } = fixture();
    await run("plan");
    store.updateCard(id, { planApproval: "approved" });
    providers.run = async () => {
      expect(store.getCard(id)?.planApproval).toBe("pending");
      store.updateCard(id, { title: "New request" });
      throw new Error("Builder failed");
    };
    expect(await run("build")).toMatchObject({ status: "failed" });
    expect(store.getCard(id)).toMatchObject({ planApproval: "none", planRunId: null });
  });

  it("reserves across processes before asynchronous preflight and cancels cleanly", async () => {
    const { orchestrator, open, id, github, store, providers, runsDir, calls } = fixture();
    const other = createOrchestrator({ store: open(), github, providers, runsDir });
    let resume!: (count: number) => void;
    github.countOpenFactoryPrs = () => new Promise(resolve => { resume = resolve; });
    const pending = orchestrator.startRun(id, { mode: "full" });
    expect(store.getActiveRunForCard(id)?.status).toBe("queued");
    await expect(other.startRun(id)).rejects.toMatchObject({ code: "run_in_progress", status: 409 });
    orchestrator.cancelAllActiveRuns();
    resume(0);
    const started = await pending;
    expect(await orchestrator.waitForRun(started.id)).toMatchObject({ status: "failed", error: "Cancelled." });
    expect(store.getActiveRunForCard(id)).toBeNull();
    expect(calls).toEqual([]);
  });

  it("reserves the last PR slot before a second builder can start", async () => {
    const { store, run, orchestrator, github, providers, calls } = fixture();
    store.createCard(makeCard({ id: "second", issue: null }));
    github.openPrs = 1;
    const invoke = providers.run;
    let concurrent: Promise<unknown> | undefined;
    providers.run = async ctx => {
      if (ctx.role === "builder" && !concurrent) {
        concurrent = orchestrator.startRun("second").then(start => orchestrator.waitForRun(start.id));
        await concurrent;
      }
      return invoke(ctx);
    };
    expect(await run("full")).toMatchObject({ status: "pr_ready" });
    expect(await concurrent).toMatchObject({ status: "blocked", error: expect.stringContaining("in progress") });
    expect(calls.filter(ctx => ctx.role === "builder")).toHaveLength(1);
  });

  it("closes the run when the artifact directory cannot be created", async () => {
    const { id, github, store, providers, runsDir } = fixture();
    const file = path.join(runsDir, "file");
    writeFileSync(file, "");
    const broken = createOrchestrator({ store, github, providers, runsDir: file });
    const run = await broken.startRun(id, { mode: "plan" });
    expect(run.status).toBe("failed");
    expect(store.getActiveRunForCard(id)).toBeNull();
    expect(store.listRunEvents(run.id).at(-1)?.event).toBe("done");
  });
});
