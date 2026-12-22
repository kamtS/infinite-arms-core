import { existsSync, statSync } from "node:fs";
import path from "node:path";
import express from "express";
import helmet from "helmet";
import {
  buildDefaultManifest, FactoryConfigError, slugify,
  type BoardDef, type FactoryManifest, type WrapProductRequest
} from "@infinite-arms/shared";
import { createBoardAdapter } from "../boards/index.js";
import { ManifestConflictError, saveManifest } from "../config-loader.js";
import type { BoardAdapter, DigestService, FactoryStore, GithubGateway, Orchestrator, ProviderRegistry } from "../contracts.js";
import { redactTokens } from "../store/redact.js";
import { cardRoutes } from "./cards.js";
import { asyncRoute, FactoryHttpError, jsonErrors, notFound } from "./errors.js";
import { isLoopbackHostHeader, requireBearer, type RemoteAccess } from "./loopback.js";
import { runRoutes } from "./runs.js";
import { supportRoutes, type SupportIntakeOptions } from "./support.js";
import { bodyFields, invalidBody, oneOf, text, validateManifest, validateRoute } from "./validation.js";
import { workerRoutes, type WorkerRateLimitOptions } from "./workers.js";

interface HttpDependencies {
  store: FactoryStore;
  github: GithubGateway;
  orchestrator: Orchestrator;
  digest: DigestService;
  providers: ProviderRegistry;
  configsDir?: string;
  webDist?: string;
  /** Serve the built web UI from `webDist`. INFINITE_ARMS_UI=off sets this to false (headless API). */
  serveUi?: boolean;
  /**
   * Set only when the operator explicitly allowed a non-loopback bind
   * (INFINITE_ARMS_ALLOW_REMOTE=1 plus INFINITE_ARMS_API_TOKEN). Every /api
   * route except /api/health then needs `Authorization: Bearer <token>`.
   */
  remote?: RemoteAccess | null;
  /** Board adapter factory; defaults to `createBoardAdapter(manifest, { store, github })`. */
  boardAdapterFor?: (manifest: FactoryManifest) => BoardAdapter;
  /** Express `trust proxy` setting; only set it when a reverse proxy you control fronts this server. */
  trustProxy?: number | string;
  /** Host-verified support identity and intake limits for embedded deployments. */
  supportIntake?: SupportIntakeOptions;
  /** Remote worker identity endpoints are opt-in; local runs remain the default. */
  workersEnabled?: boolean;
  /** Optional rate limits for worker enrolment, claim polling, and failed authentication. */
  workerRateLimits?: WorkerRateLimitOptions;
}

function boardIdFor(name: string, manifest: FactoryManifest): string {
  const base = slugify(name).replace(/-$/, "");
  if (!base) invalidBody("Enter a board name with a letter or number.");
  const used = new Set(manifest.boards.map(({ id }) => id));
  let id = base;
  for (let index = 2; used.has(id); index++) id = `${base}-${index}`;
  return id;
}

function checkoutExists(checkout: string): boolean {
  return statSync(checkout, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

function protectBuiltin(): never {
  throw new FactoryHttpError(409, "builtin_board", "The built-in board cannot be removed or have its filter changed.");
}

function sameOrigin(origin: string, host: string | undefined): boolean {
  try {
    return !!host && new URL(origin).host.toLowerCase() === host.toLowerCase();
  } catch {
    return false;
  }
}

export function createHttp({
  store, github, orchestrator, digest, providers, configsDir = "configs", webDist = "web/dist",
  serveUi = true, remote = null, boardAdapterFor, trustProxy, supportIntake, workersEnabled = false,
  workerRateLimits
}: HttpDependencies) {
  const app = express();
  const api = express.Router();
  app.disable("x-powered-by");
  if (trustProxy !== undefined) app.set("trust proxy", trustProxy);
  app.use(helmet());
  app.use((req, _res, next) => {
    const origin = req.get("origin");
    const writes = !["GET", "HEAD", "OPTIONS"].includes(req.method);
    if (remote) {
      // Remote mode: the bearer token (below) is the gate; still refuse cross-site writes.
      if (origin && writes && !sameOrigin(origin, req.get("host"))) {
        next(new FactoryHttpError(403, "cross_origin", "Send changes from the same origin."));
        return;
      }
      next();
      return;
    }
    if (!isLoopbackHostHeader(req.get("host"))) {
      next(new FactoryHttpError(403, "loopback_only", "Open Infinite Arms using a loopback address."));
      return;
    }
    if (origin && writes &&
      !/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i.test(origin)) {
      next(new FactoryHttpError(403, "loopback_only", "Send changes from a loopback origin."));
      return;
    }
    next();
  });
  const workers = workersEnabled ? workerRoutes(store, orchestrator, workerRateLimits, github) : null;
  if (workersEnabled) store.expireLeases();
  if (workers) api.use("/worker/v1", express.json({ limit: "256kb" }), workers.worker);
  if (remote) api.use(requireBearer(remote));
  api.use(express.json({ limit: "256kb" }));
  if (workers) api.use("/workers", workers.admin);

  const product = (slug: string) => store.getProduct(slug) ?? notFound("Product");
  const board = (slug: string, id: string) => store.getBoard(slug, id) ?? notFound("Board");
  const allowDemoRoute = github.mode === "demo";
  const adapterFor = boardAdapterFor ?? ((manifest: FactoryManifest) => createBoardAdapter(manifest, { store, github }));

  function persist(manifest: FactoryManifest, expected: FactoryManifest | null) {
    store.transaction(() => {
      store.upsertProduct(manifest);
      try {
        saveManifest(configsDir, manifest, { allowDemoRoute, expected });
      } catch (error) {
        if (error instanceof ManifestConflictError) throw new FactoryHttpError(409, "config_conflict", error.message);
        throw error;
      }
    });
  }

  api.get("/health", (_req, res) => res.json({ ok: true, mode: github.mode }));

  api.get("/products", (_req, res) => {
    res.json({
      products: store.listProducts().map(({ manifest, lastSyncedAt }) => ({
        ...manifest.product, boardAdapter: manifest.board.adapter, labelPolicy: manifest.github.labelPolicy,
        mode: github.mode, lastSyncedAt,
        openCardCount: store.listCards(manifest.product.slug).filter(({ column }) => column !== "done").length
      }))
    });
  });

  api.post("/products", (req, res) => {
    const body = bodyFields(req.body, ["slug", "name", "repo", "checkout", "defaultBranch"]);
    let manifest: FactoryManifest;
    try {
      manifest = buildDefaultManifest(body as unknown as WrapProductRequest);
    } catch (error) {
      if (error instanceof FactoryConfigError) throw new FactoryHttpError(400, "invalid_manifest", error.message);
      throw error;
    }
    if (store.getProduct(manifest.product.slug)) {
      throw new FactoryHttpError(409, "product_exists", "A product already uses this slug.");
    }
    persist(manifest, null);
    res.status(201).json({ manifest, checkoutExists: checkoutExists(manifest.product.checkout), lastSyncedAt: null });
  });

  api.get("/products/:slug", (req, res) => {
    const current = product(req.params.slug);
    res.json({ ...current, checkoutExists: checkoutExists(current.manifest.product.checkout) });
  });

  api.patch("/products/:slug/route", (req, res) => {
    const { slug } = req.params;
    const { manifest } = product(slug);
    const body = bodyFields(req.body, ["route", "applyToIdleCards"]);
    if (body.route === undefined) invalidBody("Provide a route.");
    if (body.applyToIdleCards !== undefined && typeof body.applyToIdleCards !== "boolean") {
      invalidBody("applyToIdleCards must be a boolean.");
    }
    const updated = validateRoute(manifest, body.route, allowDemoRoute, providers);
    let updatedCards = 0;
    let skippedActiveCards = 0;
    store.transaction(() => {
      if (workersEnabled) store.expireLeases();
      if (body.applyToIdleCards) {
        for (const existing of store.listCards(slug)) {
          if (existing.column === "done") continue;
          if (store.getActiveRunForCard(existing.id)) {
            skippedActiveCards += 1;
            continue;
          }
          if (JSON.stringify(existing.route) !== JSON.stringify(updated.route)) {
            store.updateCard(existing.id, { route: updated.route });
            updatedCards += 1;
          }
        }
      }
      persist(updated, manifest);
    });
    res.json({ manifest: updated, updatedCards, skippedActiveCards });
  });

  api.post("/products/:slug/sync", asyncRoute<{ slug: string }>(async (req, res) => {
    bodyFields(req.body, []);
    const { manifest } = product(req.params.slug);
    const adapter = adapterFor(manifest);
    try {
      res.json(await adapter.syncCards(manifest));
    } catch (error) {
      if (error instanceof FactoryHttpError) throw error;
      const detail = error instanceof Error ? redactTokens(error.message).slice(0, 200) : "";
      throw new FactoryHttpError(503, "board_unavailable",
        `The ${adapter.kind} board could not be synced.${detail ? ` ${detail}` : ""} Your cards are safe; try again.`);
    }
  }));

  api.get("/products/:slug/boards", (req, res) => {
    product(req.params.slug);
    res.json({ boards: store.listBoards(req.params.slug) });
  });

  function persistBoards(manifest: FactoryManifest, boards: BoardDef[]): FactoryManifest {
    const updated = validateManifest({ ...manifest, boards }, allowDemoRoute);
    persist(updated, manifest);
    return updated;
  }

  api.post("/products/:slug/boards", (req, res) => {
    const { manifest } = product(req.params.slug);
    const body = bodyFields(req.body, ["name", "filter", "verify"]);
    const name = text(body.name, "board name").trim();
    const id = boardIdFor(name, manifest);
    const updated = persistBoards(manifest, [...manifest.boards, {
      id, name, filter: body.filter as BoardDef["filter"], verify: (body.verify === undefined ? [] : body.verify) as string[]
    }]);
    res.status(201).json({ board: updated.boards.find((item) => item.id === id) });
  });

  api.patch("/products/:slug/boards/:boardId", (req, res) => {
    const { slug, boardId } = req.params;
    const { manifest } = product(slug);
    const existing = board(slug, boardId);
    const body = bodyFields(req.body, ["name", "filter", "verify"]);
    if ((existing.builtin || boardId === "global") && body.filter !== undefined) protectBuiltin();
    const updated = persistBoards(manifest, manifest.boards.map((item) =>
      item.id === boardId ? { ...item, ...body } : item
    ));
    res.json({ board: updated.boards.find(({ id }) => id === boardId) });
  });

  api.delete("/products/:slug/boards/:boardId", (req, res) => {
    const { slug, boardId } = req.params;
    const { manifest } = product(slug);
    const existing = board(slug, boardId);
    if (existing.builtin || boardId === "global") protectBuiltin();
    persistBoards(manifest, manifest.boards.filter(({ id }) => id !== boardId));
    res.status(204).end();
  });

  api.get("/providers", (_req, res) => res.json({ providers: providers.discover(), workersEnabled }));

  api.get("/products/:slug/digest/preview", (req, res) => {
    const { manifest } = product(req.params.slug);
    const cadence = oneOf(req.query.cadence ?? "daily", ["daily", "weekly"], "digest cadence");
    res.json(digest.preview(manifest, cadence));
  });

  api.post("/products/:slug/digest/send", asyncRoute<{ slug: string }>(async (req, res) => {
    const { manifest } = product(req.params.slug);
    const body = bodyFields(req.body, ["cadence"]);
    const cadence = oneOf(body.cadence, ["daily", "weekly"], "digest cadence");
    res.json(await digest.send(manifest, cadence));
  }));

  api.use(cardRoutes(store, github, orchestrator, providers, workersEnabled));
  api.use(runRoutes(store, orchestrator, workersEnabled));
  api.use(supportRoutes(store, github, persist, allowDemoRoute, supportIntake));
  api.use(() => notFound("Endpoint"));
  app.use("/api", api);

  // Serve the standalone Shadow DOM support widget cross-origin so host apps can embed it.
  app.get("/widget/support.js", (_req, res, next) => {
    const candidates = [
      webDist ? path.resolve(webDist, "widget/support.js") : null,
      path.resolve("web/public/widget/support.js")
    ].filter((p): p is string => Boolean(p));
    const scriptPath = candidates.find((p) => existsSync(p));
    if (!scriptPath) {
      next();
      return;
    }
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    res.setHeader("Cache-Control", "public, max-age=300");
    res.type("application/javascript; charset=utf-8").sendFile(scriptPath);
  });

  if (serveUi && webDist && existsSync(webDist)) app.use(express.static(webDist));
  app.use(() => notFound("Page"));
  app.use(jsonErrors);
  return app;
}
