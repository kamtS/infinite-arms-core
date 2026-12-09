import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseManifest, type FactoryManifest, type ParseManifestOptions } from "@infinite-arms/shared";

const suffix = ".factory.config.json";

/**
 * Example product wraps that ship with the repo. `configs/*.factory.config.json`
 * is gitignored so an operator's private wraps never reach git; on a fresh clone
 * demo mode falls back to these so `npm run dev:demo` works straight away.
 */
export const DEMO_EXAMPLE_CONFIGS = [
  "nextjs-app.factory.config.json",
  "trello-headless.factory.config.json"
] as const;

function parseFile(dir: string, name: string, options?: ParseManifestOptions): FactoryManifest {
  try {
    return parseManifest(JSON.parse(readFileSync(join(dir, name), "utf8")), options);
  } catch (error) {
    throw new Error(`Invalid Infinite Arms config "${name}"`, { cause: error });
  }
}

function addUnique(manifests: Map<string, FactoryManifest>, manifest: FactoryManifest, name: string): void {
  if (manifests.has(manifest.product.slug)) {
    throw new Error(`Invalid Infinite Arms config "${name}"`, { cause: new Error("Duplicate product slug") });
  }
  manifests.set(manifest.product.slug, manifest);
}

/** Reads every `*.factory.config.json` in a directory. A missing directory has no configs. */
export function loadManifests(configsDir: string, options?: ParseManifestOptions): FactoryManifest[] {
  const manifests = new Map<string, FactoryManifest>();
  if (!existsSync(configsDir)) return [];
  for (const name of readdirSync(configsDir).sort()) {
    if (!name.endsWith(suffix)) continue;
    addUnique(manifests, parseFile(configsDir, name, options), name);
  }
  return [...manifests.values()];
}

export interface ProductManifestSource {
  manifests: FactoryManifest[];
  /** `configs` when operator configs were found, `examples` for the in-memory demo fallback. */
  source: "configs" | "examples";
}

/**
 * Loads operator configs. In demo mode with no operator configs, loads the
 * bundled examples in memory instead. Live mode never falls back to examples.
 */
export function loadProductManifests(opts: {
  configsDir: string;
  examplesDir: string;
  mode: "demo" | "live";
}): ProductManifestSource {
  const options = { allowDemoRoute: opts.mode === "demo" };
  const manifests = loadManifests(opts.configsDir, options);
  if (manifests.length || opts.mode !== "demo") return { manifests, source: "configs" };

  const examples = new Map<string, FactoryManifest>();
  for (const name of DEMO_EXAMPLE_CONFIGS) {
    if (!existsSync(join(opts.examplesDir, name))) continue;
    addUnique(examples, parseFile(opts.examplesDir, name, options), name);
  }
  return { manifests: [...examples.values()], source: "examples" };
}

export function saveManifest(configsDir: string, manifest: FactoryManifest): void {
  const validated = parseManifest(manifest, { allowDemoRoute: manifest.route.builder.provider === "demo" });
  mkdirSync(configsDir, { recursive: true });
  const destination = join(configsDir, validated.product.slug + suffix);
  const temp = `${destination}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(validated, null, 2) + "\n", { flag: "wx" });
    renameSync(temp, destination);
  } finally {
    rmSync(temp, { force: true });
  }
}
