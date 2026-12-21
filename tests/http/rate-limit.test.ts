import { describe, expect, it } from "vitest";
import { createSlidingWindowLimiter } from "../../server/src/http/rate-limit.js";

describe("createSlidingWindowLimiter", () => {
  it("enforces per-key sliding windows and computes Retry-After", () => {
    const limiter = createSlidingWindowLimiter(2, 10_000);
    expect(limiter.allow("a", 1_000)).toBe(true);
    expect(limiter.allow("a", 3_000)).toBe(true);
    expect(limiter.isLimited("a", 4_000)).toBe(true);
    expect(limiter.allow("a", 4_000)).toBe(false);
    // Oldest hit at 1_000 expires at 11_000 -> 7s remaining at 4_000.
    expect(limiter.retryAfterSeconds("a", 4_000)).toBe(7);

    // Different key is isolated.
    expect(limiter.allow("b", 4_000)).toBe(true);

    // Once the first hit falls out of the window, key "a" is allowed again.
    expect(limiter.isLimited("a", 11_000)).toBe(false);
    expect(limiter.allow("a", 11_000)).toBe(true);
    expect(limiter.allow("a", 11_500)).toBe(false);
  });

  it("supports separate record and isLimited checks for failed auth tracking", () => {
    const limiter = createSlidingWindowLimiter(2, 5_000);
    expect(limiter.isLimited("ip:1", 100)).toBe(false);
    expect(limiter.record("ip:1", 100)).toBe(true);
    expect(limiter.isLimited("ip:1", 200)).toBe(false);
    expect(limiter.record("ip:1", 200)).toBe(true);
    expect(limiter.isLimited("ip:1", 300)).toBe(true);
    expect(limiter.retryAfterSeconds("ip:1", 300)).toBe(5);
    expect(limiter.isLimited("ip:1", 5_100)).toBe(false);
  });

  it("bounds the client table and survives backwards clock jumps", () => {
    const limiter = createSlidingWindowLimiter(5, 1_000, 2);
    expect(limiter.allow("c1", 1_000)).toBe(true);
    expect(limiter.allow("c2", 1_000)).toBe(true);
    expect(limiter.allow("c3", 1_000)).toBe(false);
    expect(limiter.isLimited("c3", 500)).toBe(true);
    // After window expiry, old buckets are evicted and new clients succeed.
    expect(limiter.allow("c3", 2_001)).toBe(true);
  });

  it("supports evict_oldest so failure trackers never lock out 0-hit clients when full", () => {
    const limiter = createSlidingWindowLimiter(2, 10_000, { maxClients: 2, onTableFull: "evict_oldest" });
    expect(limiter.record("attacker-1", 1_000)).toBe(true);
    expect(limiter.record("attacker-2", 2_000)).toBe(true);
    // An innocent client with 0 failures is never rate-limited even when the table is full.
    expect(limiter.isLimited("good-worker", 2_500)).toBe(false);
    // Recording a third failing IP evicts the oldest key ("attacker-1") rather than locking out new traffic.
    expect(limiter.record("attacker-3", 3_000)).toBe(true);
    expect(limiter.record("attacker-3", 3_100)).toBe(true);
    expect(limiter.isLimited("attacker-3", 3_200)).toBe(true);
    expect(limiter.isLimited("good-worker", 3_200)).toBe(false);
  });

  it("handles max=0 and rejects invalid configuration", () => {
    const closed = createSlidingWindowLimiter(0, 5_000);
    expect(closed.isLimited("x", 1_000)).toBe(true);
    expect(closed.allow("x", 1_000)).toBe(false);
    expect(closed.record("x", 1_000)).toBe(false);
    expect(closed.retryAfterSeconds("x", 1_000)).toBe(5);

    expect(() => createSlidingWindowLimiter(-1, 1_000)).toThrow(RangeError);
    expect(() => createSlidingWindowLimiter(1, 0)).toThrow(RangeError);
    expect(() => createSlidingWindowLimiter(1, 1_000, 0)).toThrow(RangeError);
  });
});
