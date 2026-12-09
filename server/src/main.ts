import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createBoardAdapter } from "./boards/index.js";
import { loadProductManifests } from "./config-loader.js";
import { createDigest } from "./digest/render.js";
import { createGithub } from "./github/gateway.js";
import { createHttp } from "./http/app.js";
import { resolveBindPolicy } from "./http/loopback.js";
import { endAllRunStreams } from "./http/runs.js";
import { createOrchestrator } from "./orchestrator/run.js";
import { createProviders } from "./providers/registry.js";
import { createStore } from "./store/db.js";

const SHUTDOWN_GRACE_MS = 10_000;

async function main(): Promise<void> {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const host = process.env.HOST?.trim() || "127.0.0.1";
  const port = Number(process.env.PORT ?? 4317);
  const mode = process.env.FACTORY_MODE === "demo" ? "demo" : "live";
  const serveUi = process.env.INFINITE_ARMS_UI?.trim().toLowerCase() !== "off";

  const bind = resolveBindPolicy(host, process.env);
  if (!bind.ok) {
    console.error(bind.reason);
    process.exitCode = 1;
    return;
  }

  const configsDir = join(root, "configs");
  const { manifests, source } = loadProductManifests({ configsDir, examplesDir: join(root, "examples"), mode });
  const defaultDb = mode === "demo" ? "factory.demo.sqlite" : "factory.sqlite";
  const store = createStore(process.env.FACTORY_DB ?? join(root, "data", defaultDb));
  const github = createGithub(store, { mode, recordLabelCreate: store.recordLabelCreate });
  for (const manifest of manifests) {
    store.upsertProduct(manifest);
    // Demo seeds come from the demo GitHub gateway; external boards are never called in demo mode.
    if (mode === "demo") {
      const external = manifest.board.adapter === "trello" || manifest.board.adapter === "asana";
      if (external || manifest.board.adapter === "github-issues") await github.syncProduct(manifest);
      else await createBoardAdapter(manifest, { store, github }).syncCards(manifest);
    }
  }
  if (source === "examples") {
    console.info(`No configs/*.factory.config.json found; demo mode loaded ${manifests.length} bundled example product(s) in memory.`);
  }

  const providers = createProviders();
  const orchestrator = createOrchestrator({ store, github, providers });
  const digest = createDigest(store, { host });
  const app = createHttp({
    store, github, providers, orchestrator, digest, configsDir,
    webDist: join(root, "web", "dist"), serveUi, remote: bind.remote
  });
  const server = app.listen(port, host, () => {
    const address = server.address();
    const boundPort = address && typeof address !== "string" ? address.port : port;
    console.info(`Infinite Arms (${mode}) listening on ${host}:${boundPort}. Infinite arms. One sign-off.`);
    if (!serveUi) console.info("headless API mode (INFINITE_ARMS_UI=off): the web UI is not served.");
    if (bind.remote) console.info("Remote access enabled: every /api route except /api/health needs the bearer token.");
  });

  let stopping = false;
  const closeStore = () => {
    try {
      store.close();
    } catch {
      /* already closed */
    }
  };
  server.on("error", (error) => {
    closeStore();
    console.error(error);
    process.exitCode = 1;
  });

  const stop = (signal: NodeJS.Signals) => {
    if (stopping) return;
    stopping = true;
    console.info(`${signal} received; shutting down Infinite Arms.`);
    const force = setTimeout(() => {
      server.closeAllConnections?.();
      closeStore();
      process.exit(process.exitCode ?? 0);
    }, SHUTDOWN_GRACE_MS + 2_000);
    force.unref();

    // Stop accepting connections, end live run streams, then cancel runs and wait for them to settle.
    server.close();
    endAllRunStreams();
    server.closeIdleConnections?.();
    orchestrator.cancelAllActiveRuns();
    void orchestrator.drainActiveRuns(SHUTDOWN_GRACE_MS).finally(() => {
      server.closeAllConnections?.();
      closeStore();
      clearTimeout(force);
    });
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
