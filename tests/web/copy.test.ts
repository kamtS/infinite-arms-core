import { describe, expect, it } from "vitest";
import { isActiveRun, phaseLabel, remoteRunSummary, roleLabel, workerDetailSummary, workerStatusLabel } from "../../web/src/copy";

describe("isActiveRun", () => {
  it("treats in-flight phases as active", () => {
    expect(isActiveRun("queued")).toBe(true);
    expect(isActiveRun("planning")).toBe(true);
    expect(isActiveRun("building")).toBe(true);
    expect(isActiveRun("verifying")).toBe(true);
    expect(isActiveRun("reviewing")).toBe(true);
  });

  it("treats terminal statuses including planned as inactive", () => {
    expect(isActiveRun("planned")).toBe(false);
    expect(isActiveRun("pr_ready")).toBe(false);
    expect(isActiveRun("failed")).toBe(false);
    expect(isActiveRun("blocked")).toBe(false);
    expect(isActiveRun(null)).toBe(false);
    expect(isActiveRun(undefined)).toBe(false);
  });

  it("matches phaseLabel for planned runs", () => {
    expect(phaseLabel("planned")).toBeNull();
  });

  it("labels route roles as Planner, Builder, and Critic", () => {
    expect(roleLabel("planner")).toBe("Planner");
    expect(roleLabel("builder")).toBe("Builder");
    expect(roleLabel("reviewer")).toBe("Critic");
  });

  it("formats remote worker lease state and heartbeat age for the drawer", () => {
    expect(remoteRunSummary({ remote: false, worker: null })).toBeNull();
    expect(remoteRunSummary({
      remote: true,
      worker: { workerId: null, workerName: null, leaseState: "unclaimed", leaseExpiresAt: null, lastHeartbeatAgeSeconds: null, waitReason: "no_worker" }
    })).toBe("Remote worker: waiting (no eligible worker online)");
    expect(remoteRunSummary({
      remote: true,
      worker: { workerId: null, workerName: null, leaseState: "unclaimed", leaseExpiresAt: null, lastHeartbeatAgeSeconds: null, waitReason: "workers_busy" }
    })).toBe("Remote worker: waiting (eligible workers busy)");
    expect(remoteRunSummary({
      remote: true,
      worker: { workerId: null, workerName: null, leaseState: "unclaimed", leaseExpiresAt: null, lastHeartbeatAgeSeconds: null, waitReason: null }
    })).toBe("Remote worker: waiting for a worker");
    expect(remoteRunSummary({
      remote: true,
      worker: { workerId: "w1", workerName: "worker-a", leaseState: "leased", leaseExpiresAt: "2026-01-01T00:01:30Z", lastHeartbeatAgeSeconds: 12, waitReason: null }
    })).toBe("Remote worker: worker-a · leased · last heartbeat 12s ago");
    expect(remoteRunSummary({
      remote: true,
      worker: { workerId: "w1", workerName: "worker-a", leaseState: "leased", leaseExpiresAt: "2026-01-01T00:01:30Z", lastHeartbeatAgeSeconds: null, waitReason: null }
    })).toBe("Remote worker: worker-a · leased · no heartbeat yet");
    expect(remoteRunSummary({
      remote: true,
      worker: { workerId: "w1", workerName: "worker-a", leaseState: "cancelling", leaseExpiresAt: "2026-01-01T00:01:30Z", lastHeartbeatAgeSeconds: 130, waitReason: null }
    })).toBe("Remote worker: worker-a · cancelling · last heartbeat 2m ago");
    expect(remoteRunSummary({
      remote: true,
      worker: { workerId: "w1", workerName: "worker-a", leaseState: "expired", leaseExpiresAt: "2026-01-01T00:01:30Z", lastHeartbeatAgeSeconds: 3700, waitReason: null }
    })).toBe("Remote worker: worker-a · lease expired · last heartbeat 1h ago");
    expect(remoteRunSummary({
      remote: true,
      worker: { workerId: "w1", workerName: "worker-a", leaseState: "lost", leaseExpiresAt: null, lastHeartbeatAgeSeconds: null, waitReason: null }
    })).toBe("Remote worker: worker-a · worker lost");
    expect(remoteRunSummary({
      remote: true,
      worker: { workerId: "w1", workerName: "worker-a", leaseState: "finished", leaseExpiresAt: null, lastHeartbeatAgeSeconds: 5, waitReason: null }
    })).toBe("Remote worker: worker-a");
    expect(remoteRunSummary({
      remote: true,
      worker: { workerId: null, workerName: null, leaseState: "finished", leaseExpiresAt: null, lastHeartbeatAgeSeconds: null, waitReason: null }
    })).toBe("Remote run");
  });

  it("formats remote worker status labels and capacity summaries for the runtimes drawer", () => {
    expect(workerStatusLabel("online")).toBe("Online");
    expect(workerStatusLabel("stale")).toBe("Stale");
    expect(workerStatusLabel("revoked")).toBe("Revoked");

    expect(workerDetailSummary({
      status: "online",
      capacity: { maxConcurrentRuns: 2, activeRuns: 0 },
      lastHeartbeatAgeSeconds: 15,
      activeRuns: []
    })).toBe("0/2 active · last heartbeat 15s ago");

    expect(workerDetailSummary({
      status: "online",
      capacity: { maxConcurrentRuns: 2, activeRuns: 1 },
      lastHeartbeatAgeSeconds: 90,
      activeRuns: [{ id: "run_1", cardId: "c1", productSlug: "acme", status: "building", leaseExpiresAt: null }]
    })).toBe("1/2 active · acme (building) · last heartbeat 1m ago");

    expect(workerDetailSummary({
      status: "stale",
      capacity: { maxConcurrentRuns: 1, activeRuns: 0 },
      lastHeartbeatAgeSeconds: null,
      activeRuns: []
    })).toBe("0/1 active · no heartbeat yet");

    expect(workerDetailSummary({
      status: "revoked",
      capacity: { maxConcurrentRuns: 1, activeRuns: 0 },
      lastHeartbeatAgeSeconds: 3600,
      activeRuns: []
    })).toBe("Last heartbeat 1h ago");

    expect(workerDetailSummary({
      status: "revoked",
      capacity: { maxConcurrentRuns: 1, activeRuns: 0 },
      lastHeartbeatAgeSeconds: null,
      activeRuns: []
    })).toBe("No heartbeat recorded");
  });
});
