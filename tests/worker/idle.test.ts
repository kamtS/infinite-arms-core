import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";

describe("worker process", () => {
  it("stays alive while idle and exits after shutdown", async () => {
    const source = `
      import { createWorkerAgent } from './server/src/worker/agent.ts';
      const agent = createWorkerAgent({
        client: { heartbeat: async () => ({ cancelRunIds: [] }), claim: async () => null },
        providers: { discover: () => [] }, products: [], pollMs: 50, heartbeatMs: 1000
      });
      const running = agent.start();
      process.once('SIGTERM', () => { void running.stop(); });
      await running.done;
    `;
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", source], {
      cwd: process.cwd(), stdio: "ignore"
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(child.exitCode).toBeNull();
    } finally {
      child.kill("SIGTERM");
      const exitCode = child.exitCode !== null ? child.exitCode : await new Promise<number | null>((resolve) => {
        const timeout = setTimeout(() => {
          child.kill("SIGKILL");
          resolve(null);
        }, 2_000);
        child.once("exit", (code) => {
          clearTimeout(timeout);
          resolve(code);
        });
      });
      expect(exitCode).toBe(0);
    }
  });
});
