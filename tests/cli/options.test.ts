import { describe, expect, it } from "vitest";
import { deliveryOptions, parseCliArgs, UsageError } from "../../server/src/cli-options.js";

describe("CLI options", () => {
  for (const args of [["run", "task"], ["daemon", "--once"]]) {
    it(`requires explicit publish intent for ${args[0]}`, () => {
      const delivery = (...options: string[]) => deliveryOptions(parseCliArgs([...args, ...options]).flags);
      const dry = { dryRun: true, publishPr: false };
      expect(delivery()).toEqual(dry);
      expect(delivery("--publish-pr")).toEqual({ dryRun: false, publishPr: true });
      expect(delivery("--dry-run", "--publish-pr")).toEqual(dry);
      expect(delivery("--publish-pr", "--dry-run")).toEqual(dry);
      expect(() => delivery("--publish-pr", "--dry-run=true")).toThrow(UsageError);
      expect(() => delivery("--publish-pr", "--dryrun")).toThrow(UsageError);
    });
  }

  it("rejects ambiguous flags and extra arguments before opening a live runtime", () => {
    expect(() => parseCliArgs(["--demo=true", "run", "task"])).toThrow(UsageError);
    expect(() => parseCliArgs(["daemon", "--publish-pr", "false"])).toThrow(UsageError);
    expect(() => parseCliArgs(["daemon", "--mode", "plan"])).toThrow(UsageError);
    expect(parseCliArgs(["--demo", "plan", "task", "--provider=demo"])).toMatchObject({
      command: "plan", positionals: ["task"], flags: { demo: true, provider: "demo" }
    });
  });
});
