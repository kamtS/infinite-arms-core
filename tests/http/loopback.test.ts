import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseTrustProxy } from "../../server/src/http/loopback.js";
import { openRuntime } from "../../server/src/runtime.js";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

describe("parseTrustProxy", () => {
  it("defaults to no trusted proxy", () => {
    expect(parseTrustProxy({})).toBeUndefined();
    expect(parseTrustProxy({ INFINITE_ARMS_TRUST_PROXY: "" })).toBeUndefined();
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

describe("Docker Compose coordinator wiring", () => {
  it("forwards proxy and opt-in remote worker variables while keeping loopback binding", () => {
    const compose = readFileSync(path.join(REPO_ROOT, "compose.yaml"), "utf8");
    expect(compose).toContain('"127.0.0.1:4317:4317"');
    expect(compose).toContain('INFINITE_ARMS_TRUST_PROXY: "${INFINITE_ARMS_TRUST_PROXY:-}"');
    expect(compose).toContain('INFINITE_ARMS_WORKERS_ENABLED: "${INFINITE_ARMS_WORKERS_ENABLED:-}"');
    expect(compose).toContain('INFINITE_ARMS_WORKER_QUEUE_TIMEOUT_MS: "${INFINITE_ARMS_WORKER_QUEUE_TIMEOUT_MS:-0}"');
  });

  it("accepts empty and zero INFINITE_ARMS_WORKER_QUEUE_TIMEOUT_MS in openRuntime", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ia-compose-runtime-"));
    try {
      for (const value of ["", "0"]) {
        const runtime = openRuntime({
          root: dir,
          env: { FACTORY_MODE: "live", INFINITE_ARMS_WORKER_QUEUE_TIMEOUT_MS: value }
        });
        runtime.store.close();
      }
      expect(() => openRuntime({
        root: dir,
        env: { FACTORY_MODE: "live", INFINITE_ARMS_WORKER_QUEUE_TIMEOUT_MS: "-5" }
      })).toThrow(/non-negative integer/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
