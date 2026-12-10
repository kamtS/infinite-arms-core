import { createHash, randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import express, { type Request, type RequestHandler, type Response } from "express";
import helmet from "helmet";
import {
  buildDefaultManifest, CARD_KINDS, COLUMN_IDS, FactoryConfigError, PRIORITIES, slugify,
  type BoardDef, type Card, type FactoryManifest, type UpdateCardRequest, type WrapProductRequest
} from "@infinite-arms/shared";
import { createBoardAdapter } from "../boards/index.js";
import { saveManifest } from "../config-loader.js";
import type { BoardAdapter, DigestService, FactoryStore, GithubGateway, Orchestrator, ProviderRegistry } from "../contracts.js";
import { redactTokens } from "../store/redact.js";
import { FactoryHttpError, jsonErrors } from "./errors.js";
import { isLoopbackHostHeader, requireBearer, type RemoteAccess } from "./loopback.js";
import { runRoutes } from "./runs.js";
import { bodyFields, invalidBody, oneOf, strings, text, validateManifest } from "./validation.js";

interface HttpDependencies {
  store: FactoryStore & { transaction?<T>(write: () => T): T };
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
}

function asyncRoute<Params>(handler: (req: Request<Params>, res: Response) => Promise<void>): RequestHandler<Params> {
  return (req, res, next) => { void handler(req, res).catch(next); };
}

function notFound(entity: string): never {
  throw new FactoryHttpError(404, "not_found", `${entity} not found.`);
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

/** Card text changes invalidate any Plan Card approval. */
const PLAN_REQUIRED_MESSAGE = "Generate a Plan Card before approving this card.";

function sameOrigin(origin: string, host: string | undefined): boolean {
  try {
    return !!host && new URL(origin).host.toLowerCase() === host.toLowerCase();
  } catch {
    return false;
  }
}

export function createHttp({
  store, github, orchestrator, digest, providers, configsDir = "configs", webDist = "web/dist",
  serveUi = true, remote = null, boardAdapterFor
}: HttpDependencies) {
  const app = express();
  const api = express.Router();
  app.disable("x-powered-by");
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
  if (remote) api.use(requireBearer(remote));
  app.use(express.json({ limit: "256kb" }));

  const product = (slug: string) => store.getProduct(slug) ?? notFound("Product");
  const card = (id: string) => store.getCard(id) ?? notFound("Card");
  const board = (slug: string, id: string) => store.getBoard(slug, id) ?? notFound("Board");
  const allowDemoRoute = github.mode === "demo";
  const publishing = new Map<string, Promise<Card>>();
  const write = <T>(operation: () => T): T => store.transaction ? store.transaction(operation) : operation();
  const adapterFor = boardAdapterFor ?? ((manifest: FactoryManifest): BoardAdapter => {
    // Demo mode never calls Trello or Asana: external boards read the demo issue seeds instead.
    const external = manifest.board.adapter === "trello" || manifest.board.adapter === "asana";
    const effective = github.mode === "demo" && external
      ? { ...manifest, board: { ...manifest.board, adapter: "github-issues" as const } }
      : manifest;
    return createBoardAdapter(effective, { store, github });
  });

  /** A card counts as planned only if it is currently awaiting approval and has a Plan Card artifact. */
  const hasPlanCard = (cardId: string): boolean => {
    const current = store.getCard(cardId);
    if (!current || current.planApproval !== "pending") return false;
    return store.listRunsForCard(cardId, 20).some((run) =>
      orchestrator.getRunArtifacts(run.id).plan ||
      (github.mode === "demo" && run.mode !== "build" && run.status === "planned")
    );
  };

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
    saveManifest(configsDir, manifest);
    store.upsertProduct(manifest);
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
    const updated = validateManifest({ ...manifest, route: body.route }, allowDemoRoute);
    if (!allowDemoRoute && updated.route.builder.provider !== "demo") {
      const builderHealth = providers.getHealth(updated.route.builder.provider);
      if (!builderHealth.supportsWrite) {
        throw new FactoryHttpError(
          400,
          "invalid_route",
          `${builderHealth.label} cannot edit code, so it cannot be the builder.`
        );
      }
    }
    saveManifest(configsDir, updated);
    store.upsertProduct(updated);
    let updatedCards = 0;
    let skippedActiveCards = 0;
    if (body.applyToIdleCards) {
      write(() => {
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
      });
    }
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
    saveManifest(configsDir, updated);
    store.upsertProduct(updated);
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

  api.get("/products/:slug/cards", (req, res) => {
    const { slug } = req.params;
    product(slug);
    const id = req.query.board === undefined ? undefined : text(req.query.board, "board");
    if (id) board(slug, id);
    res.json({ cards: store.listCards(slug, id) });
  });

  api.post("/products/:slug/cards", (req, res) => {
    const { slug } = req.params;
    const { manifest } = product(slug);
    const key = req.get("Idempotency-Key");
    if (!key?.trim() || key.length > 255) {
      throw new FactoryHttpError(400, "idempotency_key_required", "Provide an Idempotency-Key header.");
    }
    const body = bodyFields(req.body, ["boardId", "kind", "priority", "title", "body", "paths"]);
    const requestHash = createHash("sha256").update(JSON.stringify([
      slug, Object.fromEntries(Object.entries(body).sort(([a], [b]) => a.localeCompare(b)))
    ])).digest("hex");
    const response = write(() => {
      const cached = store.getIdempotency(key);
      if (cached) {
        if (cached.requestHash !== requestHash) {
          throw new FactoryHttpError(409, "idempotency_conflict", "This idempotency key was already used for a different card request.");
        }
        return cached.responseJson;
      }

      const boardId = body.boardId === undefined ? "global" : text(body.boardId, "board");
      board(slug, boardId);
      const created = store.createCard({
        id: randomUUID(), productSlug: slug, boardId, column: "intake",
        kind: oneOf(body.kind, CARD_KINDS, "kind"),
        priority: body.priority === undefined ? "none" : oneOf(body.priority, PRIORITIES, "priority"),
        title: text(body.title, "title").trim(), body: text(body.body, "description"),
        paths: body.paths === undefined ? [] : strings(body.paths, "paths"),
        issue: null, route: manifest.route, labelSync: "not-applicable"
      });
      const json = JSON.stringify({ card: created });
      store.saveIdempotency(key, requestHash, json);
      store.recordActivity({
        productSlug: slug, cardId: created.id, cardTitle: created.title, kind: "card_created", summary: "Created a card."
      });
      return json;
    });
    res.status(201).type("json").send(response);
  });

  api.get("/cards/:cardId", (req, res) => {
    const current = card(req.params.cardId);
    res.json({ card: current, runs: store.listRunsForCard(current.id, 20) });
  });

  api.patch("/cards/:cardId", asyncRoute<{ cardId: string }>(async (req, res) => {
    const current = card(req.params.cardId);
    const { manifest } = product(current.productSlug);
    const body = bodyFields(req.body, ["column", "priority", "kind", "title", "body", "boardId", "paths", "route", "planApproval"]);
    const patch: UpdateCardRequest = {};
    if (body.column !== undefined) patch.column = oneOf(body.column, COLUMN_IDS, "column");
    if (body.priority !== undefined) patch.priority = oneOf(body.priority, PRIORITIES, "priority");
    if (body.kind !== undefined) patch.kind = oneOf(body.kind, CARD_KINDS, "kind");
    if (body.title !== undefined) patch.title = text(body.title, "title").trim();
    if (body.body !== undefined) patch.body = text(body.body, "description", true);
    if (body.boardId !== undefined) patch.boardId = board(current.productSlug, text(body.boardId, "board")).id;
    if (body.paths !== undefined) patch.paths = strings(body.paths, "paths");
    if (body.planApproval !== undefined) {
      // "pending" is set only by a finished plan run; clients may approve or clear.
      patch.planApproval = oneOf(body.planApproval, ["none", "approved"] as const, "plan approval");
    }
    const contentChanged = (patch.title !== undefined && patch.title !== current.title) ||
      (patch.body !== undefined && patch.body !== current.body);
    // Approval needs a fresh Plan Card for the current text: a finished plan run leaves the card
    // "pending" with a plan artifact; any edit or finished build resets it to "none".
    if (patch.planApproval === "approved" && (contentChanged ||
      (current.planApproval !== "approved" && (current.planApproval !== "pending" || !hasPlanCard(current.id))))) {
      throw new FactoryHttpError(409, "plan_required", PLAN_REQUIRED_MESSAGE);
    }
    // Editing the request invalidates any earlier approval or pending plan.
    if (contentChanged) patch.planApproval = "none";
    if (body.route !== undefined) {
      const route = validateManifest({ ...manifest, route: body.route }, allowDemoRoute).route;
      const changed = JSON.stringify(route) !== JSON.stringify(current.route);
      const active = changed && store.getActiveRunForCard(current.id);
      if (active) throw new FactoryHttpError(409, "run_in_progress", `Run ${active.id} is already in progress.`);
      patch.route = route;
    }

    let updated = write(() => {
      const next = store.updateCard(current.id, patch) ?? notFound("Card");
      const activity = { productSlug: next.productSlug, cardId: next.id, cardTitle: next.title };
      if (next.column !== current.column) {
        store.recordActivity({ ...activity, kind: "column_change", summary: "Moved the card.", fromColumn: current.column, toColumn: next.column });
      }
      if (next.planApproval === "approved" && current.planApproval !== "approved") {
        store.recordActivity({ ...activity, kind: "plan_approved", summary: "Approved the plan." });
      }
      return next;
    });
    if (updated.issue && (updated.column !== current.column || updated.priority !== current.priority || updated.kind !== current.kind)) {
      let labelSync: Card["labelSync"];
      try {
        labelSync = await github.syncCardLabels(manifest, updated);
      } catch (error) {
        if (!(error instanceof FactoryHttpError && ["github_unavailable", "github_forbidden"].includes(error.code))) throw error;
        labelSync = "not-applicable";
      }
      const latest = card(updated.id);
      if (latest.column === updated.column && latest.priority === updated.priority && latest.kind === updated.kind) {
        updated = store.updateCard(updated.id, { labelSync }) ?? latest;
      } else {
        updated = latest;
      }
    }
    res.json({ card: updated });
  }));

  api.post("/cards/:cardId/publish", asyncRoute<{ cardId: string }>(async (req, res) => {
    bodyFields(req.body, []);
    const current = card(req.params.cardId);
    const { manifest } = product(current.productSlug);
    if (current.issue) {
      res.json({ card: current });
      return;
    }
    let pending = publishing.get(current.id);
    if (!pending) {
      pending = github.publishCard(manifest, current).then((result) => write(() => {
        const updated = store.updateCard(current.id, result) ?? notFound("Card");
        store.recordActivity({
          productSlug: current.productSlug, cardId: current.id, cardTitle: updated.title,
          kind: "issue_published", summary: "Published the GitHub issue."
        });
        return updated;
      })).finally(() => publishing.delete(current.id));
      publishing.set(current.id, pending);
    }
    res.json({ card: await pending });
  }));

  api.get("/providers", (_req, res) => res.json({ providers: providers.discover() }));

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

  api.use(runRoutes(store, orchestrator));
  api.use(() => notFound("Endpoint"));
  app.use("/api", api);
  if (serveUi && webDist && existsSync(webDist)) app.use(express.static(webDist));
  app.use(() => notFound("Page"));
  app.use(jsonErrors);
  return app;
}
