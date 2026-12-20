import { describe, expect, it } from "vitest";
import { parseTrustProxy } from "../../server/src/http/loopback.js";

describe("parseTrustProxy", () => {
  it("defaults to no trusted proxy", () => {
    expect(parseTrustProxy({})).toBeUndefined();
    expect(parseTrustProxy({ INFINITE_ARMS_TRUST_PROXY: "off" })).toBeUndefined();
  });
  it("accepts hop counts and address lists", () => {
    expect(parseTrustProxy({ INFINITE_ARMS_TRUST_PROXY: "1" })).toBe(1);
    expect(parseTrustProxy({ INFINITE_ARMS_TRUST_PROXY: "loopback, 10.0.0.0/8" })).toBe("loopback, 10.0.0.0/8");
  });
  it("rejects trusting every hop", () => {
    expect(() => parseTrustProxy({ INFINITE_ARMS_TRUST_PROXY: "true" })).toThrow();
  });
});
