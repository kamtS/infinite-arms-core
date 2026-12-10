import { describe, expect, it } from "vitest";
import { isActiveRun, phaseLabel, roleLabel } from "../../web/src/copy";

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
});
