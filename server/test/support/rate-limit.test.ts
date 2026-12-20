import { describe, expect, it } from "vitest";
import { createSupportRateLimiter } from "../../src/support/rate-limit.js";

describe("support rate limiter", () => {
  it("refuses new clients at capacity while preserving existing clients' quotas", () => {
    const allow = createSupportRateLimiter(2, 1_000, 2);
    expect(allow("a", 0)).toBe(true);
    expect(allow("b", 1)).toBe(true);
    expect(allow("c", 2)).toBe(false);
    expect(allow("a", 3)).toBe(true);
    expect(allow("a", 4)).toBe(false);
    expect(allow("b", 5)).toBe(true);
  });

  it("reclaims an expired client at capacity and expires hits individually", () => {
    const allow = createSupportRateLimiter(2, 1_000, 2);
    expect(allow("a", 0)).toBe(true);
    expect(allow("b", 1)).toBe(true);
    expect(allow("a", 500)).toBe(true);
    expect(allow("c", 1_000)).toBe(false);
    expect(allow("c", 1_001)).toBe(true);
    expect(allow("a", 1_002)).toBe(true);
    expect(allow("a", 1_003)).toBe(false);
  });

  it("keeps rejected hits out of the window", () => {
    const allow = createSupportRateLimiter(1, 1_000, 1);
    expect(allow("a", 0)).toBe(true);
    expect(allow("a", 999)).toBe(false);
    expect(allow("b", 1_000)).toBe(true);
  });
});
