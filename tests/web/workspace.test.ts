import { describe, expect, it } from "vitest";
import { buildDefaultManifest, type BoardDef, type Card, type Run } from "@infinite-arms/shared";
import { boardView, updateWorkspace } from "../../web/src/workspace";
import { defaultUseRemote, latestRun, runControls } from "../../web/src/card-run";
import { artifactSource } from "../../web/src/run-artifacts";
import { normalizeRoute } from "../../web/src/route-fields";
import { showFail } from "../../web/src/copy";

const manifest = buildDefaultManifest({
  slug: "acme", name: "Acme", repo: "acme-org/acme", checkout: "/tmp/acme", defaultBranch: "main"
});
const detail = { manifest, checkoutExists: true, lastSyncedAt: null };
const boards: BoardDef[] = [
  { id: "global", name: "Global", filter: { match: "all" }, verify: [] },
  { id: "bug", name: "Bugs", filter: { any: [{ kind: "bug" }] }, verify: [] }
];

function card(patch: Partial<Card> = {}): Card {
  return {
    id: "one", productSlug: "acme", boardId: "global", column: "intake", priority: "none", kind: "bug",
    title: "Check totals", body: "", paths: [], issue: null, route: manifest.route, planApproval: "none",
    prUrl: null, labelSync: "not-applicable", latestRunStatus: null, latestVerdict: null, latestError: null,
    createdAt: "2026-01-01", updatedAt: "2026-01-01", ...patch
  };
}

describe("product and board state", () => {
  it("keeps board tabs, counts and card membership in sync after an edit", () => {
    const cards = [card(), card({ id: "two", boardId: "bug", kind: "chore", column: "ready" })];
    const edited = updateWorkspace({ cards, detail }, card({ kind: "feature" }))!;
    const view = boardView(boards, edited.cards, "bug");
    expect(view.cards.map(({ id }) => id)).toEqual(["two"]);
    expect(view.boards[1]).toMatchObject({ total: 1, counts: { intake: 0, ready: 1 } });
    expect(boardView(boards, edited.cards, "removed").cards).toHaveLength(2);
  });

  it("discards late updates from another product or an older card version", () => {
    const current = { cards: [card()], detail };
    expect(updateWorkspace(current, card({ productSlug: "northstar" }))).toBe(current);
    expect(updateWorkspace(current, card({ updatedAt: "2025-12-31" }))).toBe(current);
  });

  it("rolls back only the optimistic move that failed", () => {
    const original = card();
    const optimistic = card({ column: "building" });
    const other = card({ id: "two", column: "done" });
    const workspace = { detail, cards: [optimistic, other] };
    expect(updateWorkspace(workspace, original, optimistic)?.cards).toEqual([original, other]);
    const newer = updateWorkspace(workspace, card({ column: "in_review" }));
    expect(updateWorkspace(newer, original, optimistic)).toBe(newer);
  });
});

describe("card runs", () => {
  const demo = { demo: true, checkoutExists: false, requirePlanApproval: true, active: false };
  it("allows simulated plans without a checkout and still enforces approval", () => {
    expect(runControls(card(), demo).planBlock).toBeNull();
    expect(runControls(card({ planApproval: "pending" }), demo).runBlock).toContain("approve");
    expect(runControls(card({ planApproval: "approved" }), demo).runBlock).toBeNull();
    expect(runControls(card(), { ...demo, demo: false }).planBlock).toContain("missing");
    expect(runControls(card(), { ...demo, active: true }).planBlock).toContain("already");
  });

  it("allows remote runs without a local checkout and defaults remote only on checkout-free coordinators", () => {
    const remote = { demo: false, checkoutExists: false, requirePlanApproval: true, active: false, remote: true };
    expect(runControls(card(), remote).planBlock).toBeNull();
    expect(runControls(card({ planApproval: "pending" }), remote).runBlock).toContain("approve");
    expect(runControls(card({ planApproval: "approved" }), remote).runBlock).toBeNull();
    expect(runControls(card(), { ...remote, active: true }).planBlock).toContain("already");
    expect(runControls(card(), { ...remote, remote: false }).planBlock).toContain("missing");

    expect(defaultUseRemote({ workersEnabled: false, demo: false, checkoutExists: false })).toBe(false);
    expect(defaultUseRemote({ workersEnabled: true, demo: true, checkoutExists: false })).toBe(false);
    expect(defaultUseRemote({ workersEnabled: true, demo: false, checkoutExists: true })).toBe(false);
    expect(defaultUseRemote({ workersEnabled: true, demo: false, checkoutExists: false })).toBe(true);
  });

  it("selects the active run before newer terminal rows and ignores past verdicts", () => {
    const planned = { id: "new", createdAt: "2026-01-02", status: "planned" } as Run;
    const active = { id: "active", createdAt: "2026-01-01", status: "reviewing" } as Run;
    expect(latestRun([planned, active])).toBe(active);
    expect(latestRun([{ ...active, status: "failed" }, planned])).toBe(planned);
    expect(showFail(card({ latestRunStatus: "planned", latestVerdict: "FAIL" }))).toBe(false);
  });

  it("shows the original plan awaiting approval even if the latest run was blocked", () => {
    const latest = { id: "retry", status: "blocked" } as Run;
    const pending = card({ planRunId: "original", planApproval: "pending" });
    expect(artifactSource(pending, latest, "plan")).toBe("original");
    expect(artifactSource(pending, latest, "diff")).toBe("retry");
    expect(artifactSource({ ...pending, planApproval: "approved" }, latest, "plan")).toBe("original");
    expect(artifactSource({ ...pending, planApproval: "none" }, latest, "plan")).toBe("retry");
  });

  it("normalizes model overrides consistently for product and card routes", () => {
    const route = {
      planner: { provider: "claude", model: "  " },
      builder: { provider: "codex", model: " custom " },
      reviewer: { provider: "tfcode", model: null }
    } as const;
    expect(normalizeRoute(route)).toMatchObject({
      planner: { model: null }, builder: { model: "custom" }, reviewer: { model: null }
    });
    expect(route.builder.model).toBe(" custom ");
  });
});
