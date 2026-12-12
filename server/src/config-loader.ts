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

function manifestFiles(dir: string, options?: ParseManifestOptions, names?: readonly string[]) {
  const files = new Map<string, { name: string; manifest: FactoryManifest }>();
  if (!existsSync(dir)) return files;
  for (const name of names ?? readdirSync(dir).sort()) {
    if (!name.endsWith(suffix) || (names && !existsSync(join(dir, name)))) continue;
    const manifest = parseFile(dir, name, options);
    const slug = manifest.product.slug;
    if (files.has(slug)) {
      throw new Error(`Invalid Infinite Arms config "${name}"`, { cause: new Error("Duplicate product slug") });
    }
    files.set(slug, { name, manifest });
  }
  return files;
}

/** Reads every `*.factory.config.json` in a directory. A missing directory has no configs. */
export function loadManifests(configsDir: string, options?: ParseManifestOptions): FactoryManifest[] {
  return [...manifestFiles(configsDir, options).values()].map(({ manifest }) => manifest);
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

  const examples = manifestFiles(opts.examplesDir, options, DEMO_EXAMPLE_CONFIGS);
  return { manifests: [...examples.values()].map(({ manifest }) => manifest), source: "examples" };
}

export class ManifestConflictError extends Error {}

export function saveManifest(
  configsDir: string, manifest: FactoryManifest,
  options: ParseManifestOptions & { expected?: FactoryManifest | null } = {}
): void {
  const validated = parseManifest(manifest, options);
  const slug = validated.product.slug;
  mkdirSync(configsDir, { recursive: true });
  // The filename is an operator choice. Writing a second copy would prevent a restart.
  const existing = manifestFiles(configsDir, options).get(slug);
  const destination = join(configsDir, existing?.name ?? slug + suffix);
  if (!existing && existsSync(destination)) {
    throw new ManifestConflictError("Another product uses this config filename. Choose a different slug.");
  }
  if (existing && options.expected !== undefined && JSON.stringify(existing.manifest) !== JSON.stringify(options.expected)) {
    throw new ManifestConflictError("The product config changed on disk. Reload the server before editing it.");
  }
  const temp = `${destination}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(validated, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    renameSync(temp, destination);
  } finally {
    rmSync(temp, { force: true });
  }
}
