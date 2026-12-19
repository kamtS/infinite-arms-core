import { describe, expect, it } from "vitest";
import { bundleFits, extractPlanPaths, pathsOverlap, suggestBundles, type BundleCandidate } from "@infinite-arms/shared";

const card = (id: string, paths: string[], size: BundleCandidate["size"]): BundleCandidate => ({ id, title: `Card ${id}`, paths, size });

describe("bundle suggestions", () => {
  it("extracts path-like tokens from a plan", () => {
    const plan = "1. Edit `web/src/card.tsx` and `shared/src/index.ts`, then run `npm test`. Call `foo()`.";
    expect(extractPlanPaths(plan)).toEqual(["web/src/card.tsx", "shared/src/index.ts"]);
  });

  it("matches overlapping globs and paths", () => {
    expect(pathsOverlap("web/src/card.tsx", "web/src/**")).toBe(true);
    expect(pathsOverlap("web/**", "web/src/card.tsx")).toBe(true);
    expect(pathsOverlap("web/src/a.ts", "web/src/b.ts")).toBe(false);
    expect(pathsOverlap("web/src/**", "server/src/**")).toBe(false);
    expect(pathsOverlap("web/src", "web/srcx/a.ts")).toBe(false);
    expect(pathsOverlap("web/src/", "web/src/card.tsx")).toBe(true);
  });

  it("enforces the size cap", () => {
    expect(bundleFits(["S", "S"], "M")).toBe(true);
    expect(bundleFits(["S", "S"], "S")).toBe(false);
    expect(bundleFits(["M", "S"])).toBe(false);
    expect(bundleFits(["S", null])).toBe(false);
  });

  it("ranks by overlap then size and drops cards that break the cap or share nothing", () => {
    const paths = ["web/src/card.tsx", "web/src/columns.tsx"];
    const result = suggestBundles(paths, "S", [
      card("B", ["web/src/**"], "S"),
      card("C", ["web/src/card.tsx"], "S"),
      card("D", ["server/**"], "S"),
      card("E", ["web/src/**"], "M"),
      card("F", ["web/src/**"], null)
    ]);
    expect(result.map((s) => s.id)).toEqual(["B", "C"]);
    expect(result[0].sharedPaths).toEqual(paths);
  });

  it("counts accepted cards toward the cap", () => {
    const candidates = [card("B", ["web/**"], "S")];
    expect(suggestBundles(["web/a.ts"], "S", candidates, { accepted: [{ size: "S" }] })).toHaveLength(0);
    expect(suggestBundles(["web/a.ts"], "S", candidates, { maxPlanSize: "S" })).toHaveLength(0);
    expect(suggestBundles(["web/a.ts"], "S", candidates)).toHaveLength(1);
  });
});
