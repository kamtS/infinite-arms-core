import { describe, expect, it } from "vitest";
import { sizeExceptionView, validGrantName } from "../../web/src/size-exception";

const granted = { planRunId: "run-2", grantedBy: "Dan", grantedAt: "2026-12-21T00:00:00.000Z" };

describe("sizeExceptionView", () => {
  it("offers the action when no exception exists", () => {
    expect(sizeExceptionView({ planRunId: "run-2", sizeException: null }, "run-2")).toBe("available");
    expect(sizeExceptionView({ planRunId: "run-2" }, "run-2")).toBe("available");
  });

  it("shows granted only when the exception covers the plan on screen", () => {
    expect(sizeExceptionView({ planRunId: "run-2", sizeException: granted }, "run-2")).toBe("granted");
  });

  it("treats an exception for another plan revision as not granted", () => {
    expect(sizeExceptionView({ planRunId: "run-3", sizeException: granted }, "run-3")).toBe("available");
    expect(sizeExceptionView({ planRunId: "run-2", sizeException: granted }, "run-3")).toBe("available");
    expect(sizeExceptionView({ planRunId: null, sizeException: granted }, "run-2")).toBe("available");
  });
});

describe("validGrantName", () => {
  it("trims and requires a name", () => {
    expect(validGrantName("  Dan ")).toBe("Dan");
    expect(validGrantName("   ")).toBeNull();
  });

  it("rejects names the server would reject", () => {
    expect(validGrantName("x".repeat(121))).toBeNull();
    expect(validGrantName("x".repeat(120))).toBe("x".repeat(120));
  });
});
