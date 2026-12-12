import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadManifests, loadProductManifests, ManifestConflictError, saveManifest } from "../../server/src/config-loader.js";
import { openRuntime } from "../../server/src/runtime.js";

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

  it("preserves operator filenames and refuses to replace an unrelated product", () => {
    const name = "mine.factory.config.json";
    copyFileSync(join(examplesDir, "asana-headless.factory.config.json"), join(dir, name));
    const [existing] = loadManifests(dir);
    const renamed = { ...existing!, product: { ...existing!.product, name: "New name" } };
    saveManifest(dir, renamed);
    expect(readdirSync(dir)).toEqual([name]);
    expect(loadManifests(dir)).toEqual([renamed]);
    const other = { ...renamed, product: { ...renamed.product, slug: "mine" } };
    expect(() => saveManifest(dir, other)).toThrow(ManifestConflictError);
    expect(loadManifests(dir)).toEqual([renamed]);
  });
});

describe("shared runtime", () => {
  it("keeps CLI and server demo changes separate from live configs and cards", () => {
    const product = loadManifests(examplesDir)[0]!;
    const slug = product.product.slug;
    saveManifest(join(dir, "configs"), product);
    const cli = openRuntime({ root: dir, demo: true, env: {} });
    const edited = { ...product, product: { ...product.product, name: "Demo only" } };
    try {
      expect(cli.github.mode).toBe("demo");
      saveManifest(cli.configsDir, edited);
      cli.store.createCard({
        id: "demo-card", productSlug: slug, boardId: "global", column: "intake", kind: "bug",
        priority: "none", title: "Demo", body: "", paths: [], issue: null, route: product.route,
        labelSync: "not-applicable"
      });
    } finally {
      cli.store.close();
    }
    const server = openRuntime({ root: dir, env: { FACTORY_MODE: "demo" } });
    try {
      expect(server.manifests).toEqual([edited]);
      expect(server.store.getCard("demo-card")).toBeTruthy();
      expect(server.digest.preview(edited, "daily").transport).toBe("local");
    } finally {
      server.store.close();
    }
    const live = openRuntime({ root: dir, env: {} });
    try {
      expect(live.manifests).toEqual([product]);
      expect(live.store.getCard("demo-card")).toBeNull();
    } finally {
      live.store.close();
    }
  });

  it("refuses an unknown mode before touching disk", () => {
    expect(() => openRuntime({ root: dir, env: { FACTORY_MODE: "demoo" } })).toThrow("FACTORY_MODE");
    expect(readdirSync(dir)).toHaveLength(0);
  });
});
