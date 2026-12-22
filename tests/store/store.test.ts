import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildDefaultManifest, type Run } from "@infinite-arms/shared";
import { describe, expect, it, vi } from "vitest";
import { createStore } from "../../server/src/store/db.js";
import { loadManifests, saveManifest } from "../../server/src/config-loader.js";

const manifest = buildDefaultManifest({
  slug: "work", name: "Work", repo: "test/work", checkout: "/tmp/work", defaultBranch: "main"
});
const cardInput = {
  id: "one", productSlug: "work", boardId: "global", column: "intake", priority: "none",
  kind: "bug", title: "One", body: "", paths: [], issue: null, route: manifest.route, labelSync: "not-applicable"
} as const;
const makeInput = () => ({ ...cardInput, paths: [] as string[] });
const timestamp = new Date().toISOString();

function run(input: Partial<Run> = {}): Run {
  return {
    id: "run-1", cardId: "one", productSlug: "work", mode: "full", dryRun: false,
    status: "queued", route: manifest.route, branch: "factory/work-one", worktree: "/tmp/worktree",
    baseSha: "base", headSha: null, prUrl: null, verdict: null, error: null, startedAt: null,
    finishedAt: null, createdAt: timestamp, ...input
  };
}

describe("SQLite store", () => {
  it("persists worker identity and revocation across restarts", () => {
    const directory = mkdtempSync(join(tmpdir(), "factory-workers-"));
    const file = join(directory, "store.sqlite");
    try {
      const first = createStore(file);
      const worker = {
        id: "worker-1", name: "Mallory", capabilities: { protocol: 1 },
        enrolledAt: timestamp, lastHeartbeatAt: null, revokedAt: null
      };
      first.createWorkerEnrolment("enrol-hash", "9999-01-01T00:00:00Z");
      expect(first.enrolWorker("enrol-hash", worker, "a".repeat(64))).toBe(true);
      expect(first.enrolWorker("enrol-hash", worker, "b".repeat(64))).toBe(false);
      first.heartbeatWorker(worker.id, { protocol: 1, ready: true });
      first.close();

      const second = createStore(file);
      expect(second.listWorkers()).toMatchObject([{ id: worker.id, lastHeartbeatAt: expect.any(String) }]);
      expect(second.getWorkerByTokenHash("a".repeat(64))?.id).toBe(worker.id);
      expect(second.revokeWorker(worker.id)).toBe(true);
      expect(second.getWorkerByTokenHash("a".repeat(64))).toBeNull();
      expect(second.heartbeatWorker(worker.id, worker.capabilities)).toBeNull();
      second.close();

      const third = createStore(file);
      expect(third.listWorkers()[0]?.revokedAt).toEqual(expect.any(String));
      third.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("pins a remote run to one worker, fails lost leases, and rejects revoked workers", () => {
    const store = createStore(":memory:");
    try {
      store.upsertProduct(manifest);
      for (const id of ["one", "two"]) store.createCard({ ...makeInput(), id });
      store.createRun(run());
      store.createRun(run({ id: "run-2", cardId: "two" }));
      const capabilities = {
        protocol: 1,
        roles: ["planner", "builder", "reviewer"],
        providers: [
          { provider: "claude", ready: true },
          { provider: "codex", ready: true },
          { provider: "tfcode", ready: true }
        ],
        products: [{ slug: "work", checkoutPresent: true }],
        capacity: { maxConcurrentRuns: 1 }
      };
      for (const [id, hash] of [["a", "a"], ["b", "b"]] as const) {
        store.createWorkerEnrolment(`enrol-${id}`, "9999-01-01T00:00:00Z");
        store.enrolWorker(`enrol-${id}`, {
          id, name: id, capabilities, enrolledAt: timestamp, lastHeartbeatAt: null, revokedAt: null
        }, hash.repeat(64));
      }
      expect(store.claimRun("a", 90)).toBeNull();
      expect(store.markRunRemote("run-1")).toBe(true);
      const first = store.claimRun("a", 90);
      expect(first).toMatchObject({ workerId: "a", run: { id: "run-1" } });
      expect(store.claimRun("b", 90)).toBeNull();
      expect(store.getRunLease("run-1")).toMatchObject({ remote: true, workerId: "a", leaseId: first?.leaseId });
      expect(store.claimRun("a", 90)).toBeNull();
      expect(store.markRunRemote("run-2")).toBe(true);
      expect(store.claimRun("b", 90)).toMatchObject({ workerId: "b", run: { id: "run-2" } });

      expect(store.claimRun("a", -1)).toBeNull();
      store.extendLeases("a", -1);
      expect(store.getRun("run-1")?.worker).toMatchObject({ workerId: "a", workerName: "a", leaseState: "expired" });
      expect(store.expireLeases()).toBe(1);
      expect(store.getRun("run-1")).toMatchObject({ status: "failed", error: "worker_lost" });
      expect(store.listRunEvents("run-1").at(-1)).toMatchObject({ event: "done", data: { status: "failed", error: "worker_lost" } });
      expect(store.getCard("one")).toMatchObject({ latestRunStatus: "failed", latestError: "worker_lost" });
      expect(store.getRun("run-1")?.worker).toMatchObject({ workerId: "a", workerName: "a", leaseState: "lost" });

      // Worker summaries classify online vs stale heartbeats and list active runs held.
      store.heartbeatWorker("b", capabilities);
      const online = store.listWorkerSummaries(120).find((w) => w.id === "b");
      expect(online).toMatchObject({
        status: "online",
        capacity: { maxConcurrentRuns: 1, activeRuns: 1 },
        activeRuns: [{ id: "run-2", cardId: "two", productSlug: "work", status: "queued" }]
      });
      const stale = store.listWorkerSummaries(-1).find((w) => w.id === "b");
      expect(stale?.status).toBe("stale");
      expect(store.getRun("run-2")?.status).toBe("queued");
      expect(store.revokeWorker("b")).toBe(true);
      expect(store.getRun("run-2")).toMatchObject({ status: "failed", error: "worker_lost" });
      expect(store.listRunEvents("run-2").at(-1)).toMatchObject({ event: "done", data: { status: "failed", error: "worker_lost" } });
      expect(store.getCard("two")).toMatchObject({ latestRunStatus: "failed", latestError: "worker_lost" });
      expect(store.claimRun("b", 90)).toBeNull();
    } finally {
      store.close();
    }
  });

  it("resumes a valid lease after a coordinator restart and fails an expired one", () => {
    const directory = mkdtempSync(join(tmpdir(), "factory-restart-"));
    try {
      const path = join(directory, "factory.db");
      const capabilities = {
        protocol: 1, roles: ["planner", "builder", "reviewer"],
        providers: [{ provider: "claude", ready: true }, { provider: "codex", ready: true }, { provider: "tfcode", ready: true }],
        products: [{ slug: "work", checkoutPresent: true }], capacity: { maxConcurrentRuns: 2 }
      };
      const first = createStore(path);
      first.upsertProduct(manifest);
      for (const id of ["one", "two"]) first.createCard({ ...makeInput(), id });
      first.createRun(run());
      first.createRun(run({ id: "run-2", cardId: "two" }));
      first.createWorkerEnrolment("enrol-a", "9999-01-01T00:00:00Z");
      first.enrolWorker("enrol-a", {
        id: "a", name: "a", capabilities, enrolledAt: timestamp, lastHeartbeatAt: null, revokedAt: null
      }, "a".repeat(64));
      first.markRunRemote("run-1");
      first.markRunRemote("run-2");
      const live = first.claimRun("a", 90)!;
      const lapsed = first.claimRun("a", 90)!;
      first.close();

      const second = createStore(path);
      try {
        expect(second.getRunLease(live.run.id)).toMatchObject({ workerId: "a", leaseId: live.leaseId });
        expect(second.expireLeases()).toBe(0);
        expect(second.recordWorkerProgress("a", live.run.id, live.leaseId, 1, [], null, 90).outcome).toBe("accepted");
        expect(second.getRun(live.run.id)).toMatchObject({ status: "queued", error: null });
        expect(second.recordWorkerProgress("a", lapsed.run.id, "wrong-lease", 1, [], null, 90).outcome).toBe("lease_lost");
        second.extendLeases("a", -1);
        expect(second.expireLeases()).toBe(2);
        expect(second.getRun(lapsed.run.id)).toMatchObject({ status: "failed", error: "worker_lost" });
      } finally {
        second.close();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("keeps the board usable and queues remote runs when every worker is offline", () => {
    const store = createStore(":memory:");
    try {
      store.upsertProduct(manifest);
      store.createCard({ ...makeInput(), id: "one" });
      store.createRun(run());
      expect(store.markRunRemote("run-1")).toBe(true);
      expect(store.listWorkers()).toEqual([]);
      expect(store.claimRun("missing", 90)).toBeNull();
      expect(store.expireLeases()).toBe(0);
      expect(store.getRun("run-1")).toMatchObject({ status: "queued", error: null });
      store.createCard({ ...makeInput(), id: "two", title: "Two" });
      expect(store.updateCard("two", { column: "ready" })).toMatchObject({ column: "ready" });
      expect(store.getCard("one")).toMatchObject({ id: "one" });
    } finally {
      store.close();
    }
  });

  it("times out only unclaimed remote runs when a queue limit is configured", () => {
    const store = createStore(":memory:", 1_000);
    try {
      store.upsertProduct(manifest);
      for (const id of ["one", "two"]) store.createCard({ ...makeInput(), id });
      const createdAt = new Date().toISOString();
      store.createRun(run({ createdAt }));
      store.markRunRemote("run-1");
      store.createRun(run({ id: "run-2", cardId: "two", createdAt }));
      expect(store.expireLeases()).toBe(0);
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.now() + 1_001);
      expect(store.expireLeases()).toBe(1);
      expect(store.getRun("run-1")).toMatchObject({ status: "failed", error: "worker_queue_timeout" });
      expect(store.getCard("one")).toMatchObject({ latestRunStatus: "failed", latestError: "worker_queue_timeout" });
      expect(store.listRunEvents("run-1").at(-1)).toMatchObject({ event: "done", data: { error: "worker_queue_timeout" } });
      expect(store.getRun("run-2")?.status).toBe("queued");
      expect(store.claimRun("missing", 90)).toBeNull();
    } finally {
      vi.useRealTimers();
      store.close();
    }
  });

  it("routes remote claims by required roles, ready providers, and model support", () => {
    const store = createStore(":memory:");
    try {
      store.upsertProduct(manifest);
      for (const id of ["one", "two", "three"]) store.createCard({ ...makeInput(), id });
      store.createRun(run({ id: "run-build", cardId: "one", mode: "build" }));
      store.createRun(run({ id: "run-plan", cardId: "two", mode: "plan" }));
      store.createRun(run({
        id: "run-model", cardId: "three", mode: "plan",
        route: { ...manifest.route, planner: { provider: "claude", model: "claude-opus-5-5" } }
      }));
      for (const id of ["run-build", "run-plan", "run-model"]) store.markRunRemote(id);

      const enrol = (id: string, hash: string, capabilities: Record<string, unknown>) => {
        store.createWorkerEnrolment(`enrol-${id}`, "9999-01-01T00:00:00Z");
        store.enrolWorker(`enrol-${id}`, {
          id, name: id, capabilities, enrolledAt: timestamp, lastHeartbeatAt: null, revokedAt: null
        }, hash.repeat(64));
      };
      enrol("empty", "a", {
        protocol: 1, roles: [], providers: [], products: [{ slug: "work", checkoutPresent: true }],
        capacity: { maxConcurrentRuns: 1 }
      });
      enrol("unready", "b", {
        protocol: 1, roles: ["planner"], providers: [{ provider: "claude", ready: false }],
        products: [{ slug: "work", checkoutPresent: true }], capacity: { maxConcurrentRuns: 1 }
      });
      enrol("planner-only", "c", {
        protocol: 1, roles: ["planner"],
        providers: [{ provider: "claude", models: ["claude-sonnet-4"], ready: true }],
        products: [{ slug: "work", checkoutPresent: true }], capacity: { maxConcurrentRuns: 2 }
      });
      enrol("builder", "d", {
        protocol: 1, roles: ["builder", "reviewer"],
        providers: [{ provider: "codex", ready: true }, { provider: "tfcode", ready: true }],
        products: [{ slug: "work", checkoutPresent: true }], capacity: { maxConcurrentRuns: 1 }
      });

      expect(store.claimRun("empty", 90)).toBeNull();
      expect(store.claimRun("unready", 90)).toBeNull();
      // Skips run-build (missing builder/reviewer) and claims run-plan without head-of-line blocking.
      expect(store.claimRun("planner-only", 90)).toMatchObject({ workerId: "planner-only", run: { id: "run-plan" } });
      // Model mismatch or explicit empty model list blocks run-model until capabilities advertise the required model.
      expect(store.claimRun("planner-only", 90)).toBeNull();
      store.heartbeatWorker("planner-only", {
        protocol: 1, roles: ["planner"],
        providers: [{ provider: "claude", models: [], ready: true }],
        products: [{ slug: "work", checkoutPresent: true }], capacity: { maxConcurrentRuns: 2 }
      });
      expect(store.claimRun("planner-only", 90)).toBeNull();
      store.heartbeatWorker("planner-only", {
        protocol: 1, roles: ["planner"],
        providers: [{ provider: "claude", models: ["claude-opus-5-5"], ready: true }],
        products: [{ slug: "work", checkoutPresent: true }], capacity: { maxConcurrentRuns: 2 }
      });
      expect(store.claimRun("planner-only", 90)).toMatchObject({ workerId: "planner-only", run: { id: "run-model" } });
      expect(store.claimRun("builder", 90)).toMatchObject({ workerId: "builder", run: { id: "run-build" } });
    } finally {
      store.close();
    }
  });

  it("fails a cancelled remote run as cancelled when the worker misses the grace period", () => {
    const store = createStore(":memory:");
    try {
      store.upsertProduct(manifest);
      store.createCard(makeInput());
      store.createRun(run());
      expect(store.requestRunCancel("run-1")).toBe("not_remote");
      store.markRunRemote("run-1");
      store.createWorkerEnrolment("e", "9999-01-01T00:00:00Z");
      store.enrolWorker("e", {
        id: "w", name: "w", enrolledAt: timestamp, lastHeartbeatAt: null, revokedAt: null,
        capabilities: {
          roles: ["planner", "builder", "reviewer"],
          providers: [
            { provider: "claude", ready: true },
            { provider: "codex", ready: true },
            { provider: "tfcode", ready: true }
          ],
          products: [{ slug: "work", checkoutPresent: true }],
          capacity: { maxConcurrentRuns: 1 }
        }
      }, "a".repeat(64));
      const lease = store.claimRun("w", 3600)!;
      expect(store.requestRunCancel("run-1")).toBe("requested");
      expect(store.listCancelRequests("w")).toEqual(["run-1"]);
      expect(store.expireLeases()).toBe(0);
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.now() + 31_000);
      expect(store.recordWorkerResult("w", "run-1", lease.leaseId, "too-late", {
        status: "failed", verdict: null, headSha: null, baseSha: "base", error: "cancelled"
      })).toBe("stale_result");
      expect(store.getRun("run-1")).toMatchObject({ status: "failed", error: "cancelled" });
      expect(store.listRunEvents("run-1").at(-1)).toMatchObject({ event: "done", data: { status: "failed", error: "cancelled" } });
      expect(store.getCard("one")).toMatchObject({ latestRunStatus: "failed", latestError: "cancelled" });
      expect(store.expireLeases()).toBe(0);
      expect(store.listCancelRequests("w")).toEqual([]);
    } finally {
      vi.useRealTimers();
      store.close();
    }
  });

  it("enforces mode transitions, approved plan hash matching, and unpinned baseSha capture on remote results", () => {
    const store = createStore(":memory:");
    try {
      store.upsertProduct(manifest);
      for (const id of ["one", "two"]) store.createCard({ ...makeInput(), id });
      const capabilities = {
        protocol: 1, roles: ["planner", "builder", "reviewer"],
        providers: [
          { provider: "claude", ready: true },
          { provider: "codex", ready: true },
          { provider: "tfcode", ready: true }
        ],
        products: [{ slug: "work", checkoutPresent: true }],
        capacity: { maxConcurrentRuns: 2 }
      };
      store.createWorkerEnrolment("e-plan", "9999-01-01T00:00:00Z");
      store.enrolWorker("e-plan", {
        id: "w", name: "w", capabilities, enrolledAt: timestamp, lastHeartbeatAt: null, revokedAt: null
      }, "a".repeat(64));

      // Plan run with unpinned baseSha cannot finish as pr_ready, and records baseSha + pending approval on planned.
      store.createRun(run({ id: "plan-1", cardId: "one", mode: "plan", baseSha: "" }));
      store.markRunRemote("plan-1");
      const planLease = store.claimRun("w", 90)!;
      expect(planLease.approvedPlan).toBeNull();
      expect(store.touchWorkerLease("w", "plan-1", planLease.leaseId, 90)).toBe(true);
      expect(store.touchWorkerLease("w", "plan-1", "wrong", 90)).toBe(false);
      expect(store.recordWorkerResult("w", "plan-1", planLease.leaseId, "bad-mode", {
        status: "pr_ready", verdict: "PASS", headSha: "h1", baseSha: "worker-base", error: null
      })).toBe("stale_result");
      expect(store.recordWorkerResult("w", "plan-1", planLease.leaseId, "ok-plan", {
        status: "planned", verdict: null, headSha: null, baseSha: "worker-base", error: null, planDigest: "digest-1"
      })).toBe("accepted");
      expect(store.getRun("plan-1")).toMatchObject({ status: "planned", baseSha: "worker-base", planDigest: "digest-1" });
      expect(store.getCard("one")).toMatchObject({ planApproval: "pending", planRunId: "plan-1" });

      // Build run with pinned approved plan cannot finish as planned or with a mismatched plan hash.
      store.createRun(run({ id: "build-1", cardId: "two", mode: "build", baseSha: "pinned-base" }));
      store.markRunRemote("build-1", { approvedPlan: { runId: "plan-1", sha256: "b".repeat(64) }, planScopeDigest: "scope-1" });
      const buildLease = store.claimRun("w", 90)!;
      expect(buildLease.approvedPlan).toEqual({ runId: "plan-1", sha256: "b".repeat(64) });
      expect(buildLease.planScopeDigest).toBe("scope-1");
      expect(store.getRun("build-1")?.startedAt).toEqual(expect.any(String));
      expect(store.recordWorkerResult("w", "build-1", buildLease.leaseId, "bad-mode", {
        status: "planned", verdict: null, headSha: null, baseSha: "pinned-base", error: null
      })).toBe("stale_result");
      expect(store.recordWorkerResult("w", "build-1", buildLease.leaseId, "bad-hash", {
        status: "pr_ready", verdict: "PASS", headSha: "h2", baseSha: "pinned-base", error: null,
        approvedPlanSha256: "c".repeat(64)
      })).toBe("stale_result");
      expect(store.recordWorkerResult("w", "build-1", buildLease.leaseId, "ok-build", {
        status: "pr_ready", verdict: "PASS", headSha: "h2", baseSha: "pinned-base", error: null,
        approvedPlanSha256: "b".repeat(64)
      })).toBe("accepted");
      expect(store.getRun("build-1")).toMatchObject({ status: "pr_ready", verdict: "PASS", headSha: "h2" });
    } finally {
      store.close();
    }
  });

  it("upgrades v10 databases to v11 and persists publishPr, branchPushed, and card column transitions", () => {
    const directory = mkdtempSync(join(tmpdir(), "factory-v10-migrate-"));
    const file = join(directory, "v10.sqlite");
    try {
      const first = createStore(file);
      first.upsertProduct(manifest);
      first.createCard({ ...makeInput(), column: "ready" });
      first.createRun(run({ status: "planned" }));
      first.close();

      const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
      const db = new DatabaseSync(file);
      db.exec(`ALTER TABLE runs DROP COLUMN publish_pr;
        ALTER TABLE runs DROP COLUMN branch_pushed;
        PRAGMA user_version = 10;`);
      db.close();

      const upgraded = createStore(file);
      try {
        expect(upgraded.getCard("one")?.title).toBe("One");
        expect(upgraded.getRun("run-1")?.status).toBe("planned");
        expect(upgraded.getRunLease("run-1")).toMatchObject({ publishPr: false });

        const capabilities = {
          protocol: 1, roles: ["planner", "builder", "reviewer"],
          providers: [
            { provider: "claude", ready: true },
            { provider: "codex", ready: true },
            { provider: "tfcode", ready: true }
          ],
          products: [{ slug: "work", checkoutPresent: true }],
          capacity: { maxConcurrentRuns: 1 }
        };
        upgraded.createWorkerEnrolment("e-pub", "9999-01-01T00:00:00Z");
        upgraded.enrolWorker("e-pub", {
          id: "w-pub", name: "w-pub", capabilities, enrolledAt: timestamp, lastHeartbeatAt: null, revokedAt: null
        }, "d".repeat(64));

        upgraded.createRun(run({ id: "pub-1", mode: "build", dryRun: false, publishPr: true, baseSha: "base-1" }));
        upgraded.markRunRemote("pub-1");
        const lease = upgraded.claimRun("w-pub", 90)!;
        expect(lease.publishPr).toBe(true);
        expect(upgraded.getRunLease("pub-1")?.publishPr).toBe(true);

        expect(upgraded.recordWorkerProgress("w-pub", "pub-1", lease.leaseId, 1, [], "building", 90)).toEqual({
          outcome: "accepted", lastSeq: 1, movedToBuilding: true
        });
        expect(upgraded.getCard("one")?.column).toBe("building");

        expect(upgraded.recordWorkerResult("w-pub", "pub-1", lease.leaseId, "res-pub", {
          status: "pr_ready", verdict: "PASS", headSha: "head-1", baseSha: "base-1", error: null, branchPushed: true
        })).toBe("accepted");
        expect(upgraded.getRun("pub-1")).toMatchObject({ status: "pr_ready", publishPr: true, branchPushed: true });
        expect(upgraded.getCard("one")?.column).toBe("in_review");
        expect(upgraded.listActivity("work", "1970-01-01T00:00:00Z")).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ kind: "column_change", fromColumn: "ready", toColumn: "building" }),
            expect.objectContaining({ kind: "column_change", fromColumn: "building", toColumn: "in_review" })
          ])
        );
      } finally {
        upgraded.close();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("upgrades v9 databases to v10 without losing existing runs or cards", () => {
    const directory = mkdtempSync(join(tmpdir(), "factory-v9-migrate-"));
    const file = join(directory, "v9.sqlite");
    try {
      const first = createStore(file);
      first.upsertProduct(manifest);
      first.createCard(makeInput());
      first.createRun(run({ status: "planned" }));
      first.close();

      const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
      const db = new DatabaseSync(file);
      db.exec(`ALTER TABLE runs DROP COLUMN approved_plan_run_id;
        ALTER TABLE runs DROP COLUMN approved_plan_sha256;
        ALTER TABLE runs DROP COLUMN plan_scope_digest;
        PRAGMA user_version = 9;`);
      db.close();

      const upgraded = createStore(file);
      expect(upgraded.getCard("one")?.title).toBe("One");
      expect(upgraded.getRun("run-1")?.status).toBe("planned");
      expect(upgraded.getRunLease("run-1")).toMatchObject({ approvedPlan: null, planScopeDigest: null });
      upgraded.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("upgrades v1 once, preserving history while retiring unbound approvals", () => {
    const directory = mkdtempSync(join(tmpdir(), "factory-migrate-"));
    const file = join(directory, "old.sqlite");
    try {
      const first = createStore(file);
      first.upsertProduct(manifest);
      first.createCard(makeInput());
      first.createRun(run({ status: "planned" }));
      first.close();
      const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
      const db = new DatabaseSync(file);
      db.exec(`ALTER TABLE cards DROP COLUMN plan_run_id;
        ALTER TABLE cards DROP COLUMN bundle_card_id;
        ALTER TABLE runs DROP COLUMN plan_digest;
        UPDATE cards SET plan_approval = 'approved';
        PRAGMA user_version = 1;`);
      db.close();

      const upgraded = createStore(file);
      expect(upgraded.getCard("one")).toMatchObject({ title: "One", planApproval: "none", planRunId: null });
      expect(upgraded.getRun("run-1")?.status).toBe("planned");
      upgraded.updateCard("one", { planApproval: "pending", planRunId: "run-1" });
      upgraded.close();
      const reopened = createStore(file);
      expect(reopened.getCard("one")).toMatchObject({ planApproval: "pending", planRunId: "run-1" });
      reopened.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("persists cards, run events, sync state, and idempotency records across reopen", () => {
    const directory = mkdtempSync(join(tmpdir(), "factory-store-"));
    const file = join(directory, "nested", "store.sqlite");
    try {
      const first = createStore(file);
      first.upsertProduct(manifest);
      first.createCard(makeInput());
      first.setLastSynced("work", timestamp);
      first.createRun(run());
      first.appendRunEvent("run-1", "log", { text: "\u001b[31mghp_fakefakefake\u001b[0m" });
      first.appendRunEvent("run-1", "phase", { status: "planning" });
      first.saveIdempotency("key", "hash", '{"card":{"id":"one"}}');
      first.close();

      const second = createStore(file);
      try {
        expect(second.getProduct("work")?.lastSyncedAt).toBe(timestamp);
        expect(second.getCard("one")?.title).toBe("One");
        expect(second.listRunEvents("run-1").map((event) => event.seq)).toEqual([1, 2]);
        expect(second.listRunEvents("run-1")[0]?.data.text).toBe("[redacted]");
        expect(second.listRunEvents("run-1", 1)).toHaveLength(1);
        expect(second.getIdempotency("key")?.requestHash).toBe("hash");
      } finally {
        second.close();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("filters via clauses and home board, and rehomes cards when a board is removed", () => {
    const store = createStore(":memory:");
    try {
      store.upsertProduct(manifest);
      store.createBoard("work", { id: "mobile", name: "Mobile", filter: { any: [{ pathPrefix: "mobile/" }] }, verify: [] });
      store.createCard({ ...makeInput(), paths: ["mobile/screen.ts"] });
      store.createCard({ ...makeInput(), id: "two", boardId: "mobile" });
      store.createCard({ ...makeInput(), id: "three", kind: "chore" });
      store.updateCard("two", { column: "ready" });
      expect(store.listCards("work", "global")).toHaveLength(3);
      expect(store.listCards("work", "mobile").map(({ id }) => id).sort()).toEqual(["one", "two"]);
      expect(store.listBoards("work").find(({ id }) => id === "mobile")).toMatchObject({
        counts: { intake: 1, ready: 1 }, total: 2
      });
      expect(store.deleteBoard("work", "global")).toBe(false);
      expect(store.deleteBoard("work", "mobile")).toBe(true);
      expect(store.getCard("two")?.boardId).toBe("global");
      expect(store.listCards("work", "global")).toHaveLength(3);
    } finally {
      store.close();
    }
  });

  it("enforces one active run per card and counts PR-ready work in the WIP columns", () => {
    const store = createStore(":memory:");
    try {
      store.upsertProduct(manifest);
      store.createCard({ ...makeInput(), column: "in_review" });
      store.createCard({ ...makeInput(), id: "two", column: "done" });
      store.updateCard("two", { prUrl: "https://github.com/test/work/pull/2" });
      store.createRun(run({ status: "verifying" }));
      expect(store.getActiveRunForCard("one")?.id).toBe("run-1");
      expect(() => store.createRun(run({ id: "run-2" }))).toThrow();
      expect(store.countOpenPrCards("work")).toBe(0);
      store.updateRun("run-1", { status: "pr_ready", finishedAt: timestamp });
      expect(store.getActiveRunForCard("one")).toBeNull();
      expect(store.countOpenPrCards("work")).toBe(1);
    } finally {
      store.close();
    }
  });

  it("loads validated manifests and atomically replaces the same slug", () => {
    const directory = mkdtempSync(join(tmpdir(), "factory-config-"));
    try {
      saveManifest(directory, manifest);
      saveManifest(directory, { ...manifest, product: { ...manifest.product, name: "Updated" } });
      expect(loadManifests(directory)).toMatchObject([{ product: { slug: "work", name: "Updated" } }]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
