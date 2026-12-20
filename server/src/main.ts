import { join } from "node:path";
import { createBoardAdapter } from "./boards/index.js";
import { openRuntime } from "./runtime.js";
import { createHttp } from "./http/app.js";
import { parseTrustProxy, resolveBindPolicy } from "./http/loopback.js";
import { endAllRunStreams } from "./http/runs.js";

const SHUTDOWN_GRACE_MS = 10_000;

async function main(): Promise<void> {
  const host = process.env.HOST?.trim() || "127.0.0.1";
  const port = Number(process.env.PORT ?? 4317);
  const serveUi = process.env.INFINITE_ARMS_UI?.trim().toLowerCase() !== "off";

  const bind = resolveBindPolicy(host, process.env);
  if (!bind.ok) {
    console.error(bind.reason);
    process.exitCode = 1;
    return;
  }

  let trustProxy: number | string | undefined;
  try {
    trustProxy = parseTrustProxy(process.env);
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
    return;
  }

  const runtime = openRuntime();
  const { store, github, orchestrator, mode, manifests } = runtime;
  if (mode === "demo") {
    try {
      for (const manifest of manifests) {
        await createBoardAdapter(manifest, { store, github }).syncCards(manifest);
      }
    } catch (error) {
      store.close();
      throw error;
    }
  }
  if (runtime.source === "examples") {
    console.info("No operator configs found. Demo mode loaded the bundled examples.");
  }
  const app = createHttp({
    ...runtime, webDist: join(runtime.root, "web", "dist"), serveUi, remote: bind.remote,
    trustProxy, workersEnabled: process.env.INFINITE_ARMS_WORKERS_ENABLED === "1"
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
