import { createHash, randomUUID } from "node:crypto";
import { Router } from "express";
import {
  CARD_KINDS, COLUMN_IDS, PRIORITIES, extractPlanPaths, parseSuggestedSplit, parsePlanSize, planInputsChanged, suggestBundles,
  type BundleCandidate, type Card, type FactoryManifest, type RouteConfig, type UpdateCardRequest
} from "@infinite-arms/shared";
import type { FactoryStore, GithubGateway, Orchestrator, ProviderRegistry } from "../contracts.js";
import { planBlocksWork, planScopeBlockReason } from "../orchestrator/plan-scope.js";
import { asyncRoute, FactoryHttpError, notFound } from "./errors.js";
import { bodyFields, invalidBody, oneOf, strings, text, validateRoute } from "./validation.js";

const MAX_BUNDLE_CANDIDATES = 100;

export function cardRoutes(
  store: FactoryStore, github: GithubGateway, orchestrator: Orchestrator, providers: ProviderRegistry, workersEnabled = false
): Router {
  const api = Router();
  const product = (slug: string) => store.getProduct(slug) ?? notFound("Product");
  const card = (id: string) => store.getCard(id) ?? notFound("Card");
  const board = (slug: string, id: string) => store.getBoard(slug, id) ?? notFound("Board");
  const sweep = () => { if (workersEnabled) store.expireLeases(); };
  const publishing = new Map<string, Promise<Card>>();

  function hasPlan(current: Card): boolean {
    if (current.planApproval === "none") return false;
    if (orchestrator.isPlanCurrent) return orchestrator.isPlanCurrent(current);
    const run = current.planRunId ? store.getRun(current.planRunId) : store.listRunsForCard(current.id, 1)[0];
    return run?.cardId === current.id && run.status === "planned" && orchestrator.getRunArtifacts(run.id).plan;
  }

  function parsePatch(
    current: Card, body: Record<string, unknown>, manifest: FactoryManifest, route?: RouteConfig
  ): UpdateCardRequest {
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
    if (body.bundleCardId !== undefined && patch.planApproval !== "approved") {
      invalidBody("Only select a bundled card when approving a plan.");
    }
    if (route) patch.route = route;
    const routeChanged = route && JSON.stringify(route) !== JSON.stringify(current.route);
    if (routeChanged || patch.planApproval === "approved") {
      const active = store.getActiveRunForCard(current.id);
      if (active) throw new FactoryHttpError(409, "run_in_progress", `Run ${active.id} is already in progress.`);
    }
    // The caller can name the plan they saw, but cannot write the stored binding.
    if (body.planRunId !== undefined) {
      if (patch.planApproval !== "approved") invalidBody("Only provide a plan run ID when approving a plan.");
      if (text(body.planRunId, "plan run ID") !== current.planRunId) {
        throw new FactoryHttpError(409, "plan_changed", "This plan has changed. Review the current plan before approving.");
      }
    }
    if (patch.planApproval === "approved" && (planInputsChanged(current, patch) || !hasPlan(current))) {
      throw new FactoryHttpError(409, "plan_required", "Generate a Plan Card before approving this card.");
    }
    if (patch.planApproval === "approved" && manifest.rules.requirePlanApproval) {
      const plan = orchestrator.pendingPlanForCard?.(current) ?? null;
      if (plan && planBlocksWork(plan, manifest.rules, current)) {
        throw new FactoryHttpError(409, "plan_too_large", planScopeBlockReason(manifest.rules));
      }
    }
    if (patch.planApproval === "approved") {
      patch.bundleCardId = null;
      if (body.bundleCardId !== undefined) {
        const selected = card(text(body.bundleCardId, "bundled card ID"));
        if (selected.id === current.id || selected.productSlug !== current.productSlug ||
            !["intake", "ready"].includes(selected.column) || store.getActiveRunForCard(selected.id)) {
          throw new FactoryHttpError(409, "bundle_unavailable", "Select an available card from this product.");
        }
        const plan = orchestrator.pendingPlanForCard?.(current) ?? null;
        const selectedPlan = orchestrator.pendingPlanForCard?.(selected) ?? null;
        const suggestions = plan && selectedPlan ? suggestBundles(
          [...current.paths, ...extractPlanPaths(plan)], parsePlanSize(plan), [{
            id: selected.id, title: selected.title,
            paths: [...selected.paths, ...extractPlanPaths(selectedPlan)], size: parsePlanSize(selectedPlan)
          }], { maxPlanSize: manifest.rules.maxPlanSize }
        ) : [];
        if (!suggestions.length) {
          throw new FactoryHttpError(409, "bundle_unavailable", "The selected card no longer shares this plan's paths within the size cap.");
        }
        patch.bundleCardId = selected.id;
      }
    }
    return patch;
  }

  api.get("/products/:slug/cards", (req, res) => {
    const { slug } = req.params;
    product(slug);
    const id = req.query.board === undefined ? undefined : text(req.query.board, "board");
    if (id) board(slug, id);
    sweep();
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
    const response = store.transaction(() => {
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

  /** Other open cards that touch the same code as this card's plan. Suggestions only; nothing is accepted here. */
  api.get("/cards/:cardId/bundle-suggestions", (req, res) => {
    const current = card(req.params.cardId);
    const { manifest } = product(current.productSlug);
    const plan = orchestrator.pendingPlanForCard?.(current) ?? null;
    if (!plan) {
      res.json({ suggestions: [] });
      return;
    }
    const read = (other: Card): BundleCandidate => {
      const otherPlan = orchestrator.pendingPlanForCard?.(other) ?? null;
      return {
        id: other.id, title: other.title,
        paths: [...other.paths, ...(otherPlan ? extractPlanPaths(otherPlan) : [])],
        size: otherPlan ? parsePlanSize(otherPlan) : null
      };
    };
    const selected = req.query.accepted === undefined ? [] : [req.query.accepted].flat();
    const acceptedIds = new Set(selected.map(id => text(id, "accepted card ID")));
    if (acceptedIds.size > 1) {
      throw new FactoryHttpError(400, "invalid_bundle_selection", "A bundle can contain at most two Size S cards.");
    }
    const available = store.listCards(current.productSlug).filter(other =>
      other.id !== current.id && (other.column === "intake" || other.column === "ready")
    );
    if ([...acceptedIds].some(id => !available.some(other => other.id === id))) {
      throw new FactoryHttpError(400, "invalid_bundle_selection", "Select an available card from this product.");
    }
    const remaining = available.filter(other => !acceptedIds.has(other.id));
    const candidates = remaining.slice(0, MAX_BUNDLE_CANDIDATES).map(read);
    const accepted = available.filter(other => acceptedIds.has(other.id)).map(read);
    const suggestions = suggestBundles(
      [...current.paths, ...extractPlanPaths(plan)], parsePlanSize(plan), candidates,
      { maxPlanSize: manifest.rules.maxPlanSize, accepted }
    );
    res.json({ suggestions, truncated: remaining.length > MAX_BUNDLE_CANDIDATES });
  });

  api.get("/cards/:cardId", (req, res) => {
    sweep();
    const current = card(req.params.cardId);
    res.json({ card: current, runs: store.listRunsForCard(current.id, 20) });
  });

  api.patch("/cards/:cardId", asyncRoute<{ cardId: string }>(async (req, res) => {
    const body = bodyFields(req.body, [
      "column", "priority", "kind", "title", "body", "boardId", "paths", "route", "planApproval", "planRunId", "bundleCardId"
    ]);
    // Provider discovery can run CLI probes. Do that before taking the database write lock.
    let route: RouteConfig | undefined;
    if (body.route !== undefined) {
      const { manifest } = product(card(req.params.cardId).productSlug);
      route = validateRoute(manifest, body.route, github.mode === "demo", providers).route;
    }
    // Check and apply the exact same snapshot, even when the daemon shares our database.
    const { current, manifest, next } = store.transaction(() => {
      sweep();
      const current = card(req.params.cardId);
      const { manifest } = product(current.productSlug);
      const patch = parsePatch(current, body, manifest, route);
      const next = store.updateCard(current.id, patch) ?? notFound("Card");
      const activity = { productSlug: next.productSlug, cardId: next.id, cardTitle: next.title };
      if (next.column !== current.column) {
        store.recordActivity({ ...activity, kind: "column_change", summary: "Moved the card.", fromColumn: current.column, toColumn: next.column });
      }
      if (next.planApproval === "approved" && current.planApproval !== "approved") {
        store.recordActivity({ ...activity, kind: "plan_approved", summary: "Approved the plan." });
      }
      return { current, manifest, next };
    });
    let updated = next;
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

  // A person accepts the planner's suggested split: create the child cards, linked back to the parent.
  api.post("/cards/:cardId/split", (req, res) => {
    bodyFields(req.body, []);
    const created = store.transaction(() => {
      const parent = card(req.params.cardId);
      const { manifest } = product(parent.productSlug);
      const plan = (orchestrator.splittablePlanForCard ?? orchestrator.pendingPlanForCard)?.(parent) ?? null;
      if (!plan || !planBlocksWork(plan, manifest.rules)) {
        throw new FactoryHttpError(409, "split_not_needed", "Only a card whose Plan Card is too large can be split.");
      }
      const children = parseSuggestedSplit(plan);
      if (!children.length) {
        throw new FactoryHttpError(409, "split_missing", "The Plan Card has no suggested split. Re-run the plan.");
      }
      const link = `Split from "${parent.title}" (card ${parent.id}).`;
      if (store.listCards(parent.productSlug, parent.boardId).some((c) => c.body.includes(link))) {
        throw new FactoryHttpError(409, "already_split", "This card has already been split.");
      }
      const made = children.map((child) => store.createCard({
        id: randomUUID(), productSlug: parent.productSlug, boardId: parent.boardId, column: "intake",
        kind: parent.kind, priority: parent.priority, title: child.title,
        body: [link, child.check ? `Acceptance check: ${child.check}` : "", `Size: ${child.size}`].filter(Boolean).join("\n\n"),
        paths: child.paths, issue: null, route: parent.route, labelSync: "not-applicable"
      }));
      for (const c of made) {
        store.recordActivity({
          productSlug: c.productSlug, cardId: c.id, cardTitle: c.title, kind: "card_created", summary: "Created from a split."
        });
      }
      store.recordActivity({
        productSlug: parent.productSlug, cardId: parent.id, cardTitle: parent.title, kind: "card_created",
        summary: `Split into ${made.length} smaller cards.`
      });
      return made;
    });
    res.status(201).json({ cards: created });
  });

  // A person explicitly lets one oversized plan revision through the size gate. Approval, protected paths,
  // verification and independent review still apply.
  api.post("/cards/:cardId/size-exception", (req, res) => {
    const body = bodyFields(req.body, ["planRunId", "grantedBy"]);
    const planRunId = text(body.planRunId, "plan run ID");
    const grantedBy = text(body.grantedBy, "name").trim();
    if (grantedBy.length > 120) invalidBody("Enter a name of 120 characters or fewer.");
    const updated = store.transaction(() => {
      sweep();
      const current = card(req.params.cardId);
      const { manifest } = product(current.productSlug);
      const active = store.getActiveRunForCard(current.id);
      if (active) throw new FactoryHttpError(409, "run_in_progress", `Run ${active.id} is already in progress.`);
      const saved = orchestrator.sizeExceptionPlanForCard?.(current) ?? null;
      if (!saved || saved.runId !== planRunId) {
        throw new FactoryHttpError(409, "plan_changed", "This plan has changed. Review the current plan before allowing the exception.");
      }
      if (!planBlocksWork(saved.markdown, manifest.rules)) {
        throw new FactoryHttpError(409, "size_exception_not_needed", "This Plan Card is within the size cap.");
      }
      const next = store.updateCard(current.id, {
        planApproval: current.planRunId === saved.runId ? current.planApproval : "pending",
        planRunId: saved.runId,
        sizeException: { planRunId: saved.runId, grantedBy, grantedAt: new Date().toISOString() }
      }) ?? notFound("Card");
      store.recordActivity({
        productSlug: current.productSlug, cardId: current.id, cardTitle: current.title, kind: "size_exception_granted",
        summary: `${grantedBy} allowed this oversized plan to proceed to approval.`
      });
      return next;
    });
    res.json({ card: updated });
  });

  // Withdraw a size exception. Any approval that relied on it is cleared too.
  api.delete("/cards/:cardId/size-exception", (req, res) => {
    bodyFields(req.body ?? {}, []);
    const updated = store.transaction(() => {
      sweep();
      const current = card(req.params.cardId);
      if (!current.sizeException) throw new FactoryHttpError(409, "size_exception_missing", "This card has no size exception.");
      const active = store.getActiveRunForCard(current.id);
      if (active) throw new FactoryHttpError(409, "run_in_progress", `Run ${active.id} is already in progress.`);
      const next = store.updateCard(current.id, { sizeException: null, planApproval: "none" }) ?? notFound("Card");
      store.recordActivity({
        productSlug: current.productSlug, cardId: current.id, cardTitle: current.title, kind: "size_exception_cleared",
        summary: "The size exception was withdrawn."
      });
      return next;
    });
    res.json({ card: updated });
  });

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
      pending = github.publishCard(manifest, current).then((result) => store.transaction(() => {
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

  return api;
}
