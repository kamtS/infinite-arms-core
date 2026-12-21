import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadManifests, loadProductManifests } from "./config-loader.js";
import { createDigest } from "./digest/render.js";
import { createGithub } from "./github/gateway.js";
import { createOrchestrator } from "./orchestrator/run.js";
import { createProviders } from "./providers/registry.js";
import { createStore } from "./store/db.js";

interface RuntimeOptions {
  demo?: boolean;
  root?: string;
  env?: NodeJS.ProcessEnv;
}

/** The API and CLI must agree on which products, database and services belong to a mode. */
export function openRuntime({
  demo = false, root = fileURLToPath(new URL("../../", import.meta.url)), env = process.env
}: RuntimeOptions = {}) {
  const mode = demo ? "demo" : env.FACTORY_MODE?.trim() || "live";
  if (mode !== "demo" && mode !== "live") throw new Error("FACTORY_MODE must be demo or live.");

  const liveConfigs = join(root, "configs");
  const { manifests: base, source } = loadProductManifests({
    configsDir: liveConfigs, examplesDir: join(root, "examples"), mode
  });
  // Operators can try their products in demo mode without editing the live manifests.
  const configsDir = mode === "demo" ? join(root, "data", "demo-configs") : liveConfigs;
  const products = new Map(base.map((m) => [m.product.slug, m]));
  if (mode === "demo") {
    for (const m of loadManifests(configsDir, { allowDemoRoute: true })) products.set(m.product.slug, m);
  }

  const manifests = [...products.values()];
  const db = mode === "demo" ? "factory.demo.sqlite" : "factory.sqlite";
  const workerQueueTimeoutMs = Number(env.INFINITE_ARMS_WORKER_QUEUE_TIMEOUT_MS ?? 0);
  if (!Number.isSafeInteger(workerQueueTimeoutMs) || workerQueueTimeoutMs < 0) {
    throw new Error("INFINITE_ARMS_WORKER_QUEUE_TIMEOUT_MS must be a non-negative integer.");
  }
  const store = createStore(env.FACTORY_DB ?? join(root, "data", db), workerQueueTimeoutMs);
  try {
    for (const manifest of manifests) store.upsertProduct(manifest);
    const github = createGithub(store, { mode, env, recordLabelCreate: store.recordLabelCreate });
    const providers = createProviders(env);
    const runsDir = env.FACTORY_RUNS_DIR ?? join(root, "data", "runs");
    const orchestrator = createOrchestrator({ store, github, providers, mode, env, runsDir });
    const digest = createDigest(store, { mode, env, host: env.HOST?.trim() || "127.0.0.1" });
    return { mode, root, configsDir, manifests, source, store, github, providers, orchestrator, digest };
  } catch (error) {
    store.close();
    throw error;
  }
}
