import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadManifests, loadProductManifests } from "../../server/src/config-loader.js";

const examplesDir = join(process.cwd(), "examples");
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "infinite-arms-configs-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("config loader", () => {
  it("falls back to the bundled examples in demo mode on a fresh clone", () => {
    const missing = join(dir, "does-not-exist");
    expect(loadManifests(missing)).toEqual([]);
    const demo = loadProductManifests({ configsDir: missing, examplesDir, mode: "demo" });
    expect(demo.source).toBe("examples");
    expect(demo.manifests.map((m) => [m.product.slug, m.board.adapter])).toEqual([
      ["acme-storefront", "github-issues"],
      ["northstar-trello", "trello"]
    ]);
  });

  it("never falls back in live mode and prefers operator configs in demo mode", () => {
    expect(loadProductManifests({ configsDir: dir, examplesDir, mode: "live" })).toEqual({ manifests: [], source: "configs" });
    copyFileSync(join(examplesDir, "asana-headless.factory.config.json"), join(dir, "mine.factory.config.json"));
    const demo = loadProductManifests({ configsDir: dir, examplesDir, mode: "demo" });
    expect(demo.source).toBe("configs");
    expect(demo.manifests).toHaveLength(1);
    expect(demo.manifests[0]!.board.adapter).toBe("asana");
  });
});
