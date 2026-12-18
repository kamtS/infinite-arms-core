import { describe, expect, it } from "vitest";
import {
  parsePlanSize, parseSuggestedSplit, planSizeBlocked, extractPlainEnglishSummary, planTooLargeMessage
} from "@infinite-arms/shared";

const samplePlan = `# Plan Card: Big release

## Plain-English Summary
Ship the whole checkout rewrite.

Size: L
Affected Area: Checkout
What I Need From You: Just approve this plan

## Suggested split (only when Size is L)
- Cart UI | Size: S | Paths: \`web/**\`, shared/** | Check: saved state survives reload
- Payment | Size: L | Paths: x | Check: nope

---

## Technical Plan
1. Rewrite everything.
`;

describe("plan-card", () => {
  it("parses Size from the plain-English section", () => {
    expect(parsePlanSize(samplePlan)).toBe("L");
    expect(parsePlanSize("## Plain-English Summary\n\nSize: M\n")).toBe("M");
    expect(parsePlanSize("no size here")).toBeNull();
  });

  it("extracts the plain-English summary", () => {
    const summary = extractPlainEnglishSummary(samplePlan);
    expect(summary).toContain("Size: L");
    expect(summary).not.toContain("Technical Plan");
  });

  it("blocks L by default and respects maxPlanSize", () => {
    expect(planSizeBlocked("L", undefined)).toBe(true);
    expect(planSizeBlocked("M", undefined)).toBe(false);
    expect(planSizeBlocked("M", "S")).toBe(true);
    expect(planSizeBlocked("L", "M")).toBe(true);
    expect(planTooLargeMessage()).toContain("Size L");
  });

  it("parses suggested child cards and skips invalid sizes", () => {
    expect(parseSuggestedSplit(samplePlan)).toEqual([
      { title: "Cart UI", size: "S", paths: ["web/**", "shared/**"], check: "saved state survives reload" }
    ]);
    expect(parseSuggestedSplit("nothing")).toEqual([]);
  });
});
