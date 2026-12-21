#!/usr/bin/env node
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadManifests } from "../config-loader.js";
import { createProviders } from "../providers/registry.js";
import { sanitizeOutput } from "../redact.js";
import { createWorkerAgent } from "./agent.js";
import { createWorkerClient } from "./client.js";

async function main(): Promise<void> {
  const baseUrl = process.env.INFINITE_ARMS_COORDINATOR_URL?.trim();
  const workerId = process.env.INFINITE_ARMS_WORKER_ID?.trim();
  const token = process.env.INFINITE_ARMS_WORKER_TOKEN?.trim();
  if (!baseUrl || !workerId || !token) {
    throw new Error("Set INFINITE_ARMS_COORDINATOR_URL, INFINITE_ARMS_WORKER_ID and INFINITE_ARMS_WORKER_TOKEN.");
  }
  const url = new URL(baseUrl);
  if (!(["http:", "https:"].includes(url.protocol))) throw new Error("Coordinator URL must use HTTP or HTTPS.");

  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const products = loadManifests(join(root, "configs")).map((manifest) => ({
    slug: manifest.product.slug,
    checkout: manifest.product.checkout,
    name: manifest.product.name,
    repo: manifest.product.repo,
    baseRef: manifest.product.defaultBranch
  }));
  if (products.length === 0) throw new Error("Configure at least one product in configs/ before starting a worker.");

  const client = createWorkerClient({ baseUrl: url.href, env: process.env }, workerId, token);
  const agent = createWorkerAgent({
    client,
    providers: createProviders(process.env),
    products,
    env: process.env,
    onOutcome: (outcome) => console.info(`Worker run ${outcome.runId}: ${outcome.outcome}`),
    onError: (error) => console.error(sanitizeOutput(error.message, process.env))
  });
  const running = agent.start();
  let stopping = false;
  const stop = () => {
    stopping = true;
    void running.stop();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  console.info(`Worker started for ${products.length} product(s).`);
  try {
    await running.done;
    if (!stopping) process.exitCode = 1;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

main().catch((error: unknown) => {
  console.error(sanitizeOutput(error instanceof Error ? error.message : String(error), process.env));
  process.exitCode = 1;
});
