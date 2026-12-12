import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { buildDefaultManifest, parseManifest, type FactoryManifest } from "@infinite-arms/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createGithub, DemoGithubGateway } from "../../server/src/github/gateway.js";
import { applyLabels } from "../../server/src/github/labels.js";
import { createStore } from "../../server/src/store/db.js";

const initial = buildDefaultManifest({
  slug: "sample", name: "Sample", repo: "test/sample", checkout: "/tmp/sample", defaultBranch: "main"
});

const response = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });

function setup(manifest = initial) {
  const store = createStore(":memory:");
  store.upsertProduct(manifest);
  const card = store.createCard({
    id: randomUUID(), productSlug: manifest.product.slug, boardId: "global", column: "ready", kind: "bug",
    priority: "high", title: "Demo card", body: "Example body", paths: [], route: manifest.route, labelSync: "not-applicable",
    issue: { number: 9, url: "https://github.com/test/sample/issues/9", state: "open", labels: [], updatedAt: new Date().toISOString() }
  });
  return { store, card };
}

vi.mock("node:child_process", () => ({ execFile: vi.fn() }));

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

describe("GitHub gateway label policy", () => {
  it("never reads or writes repository labels in read-only mode and refuses a forced write", async () => {
    const { store, card } = setup();
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    try {
      const gateway = createGithub(store, { mode: "live", env: { GH_TOKEN: "test-token" } });
      const client = { exists: vi.fn(), create: vi.fn(), add: vi.fn() };
      await expect(applyLabels(client, initial, card)).rejects.toMatchObject({ status: 403, code: "label_policy" });
      await expect(gateway.syncCardLabels(initial, card)).resolves.toBe("read-only");
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(client.add).not.toHaveBeenCalled();
    } finally {
      store.close();
    }
  });

  it("skips a 404 label while applying the existing label without creating any", async () => {
    const manifest: FactoryManifest = structuredClone(initial);
    manifest.github.labelPolicy = "sync-existing";
    manifest.github.labelMap.column.ready = "sf:status:planned";
    manifest.github.labelMap.kind.bug = "sf:kind:bug";
    const { store, card } = setup(manifest);
    const fetchSpy = vi.fn()
      .mockResolvedValueOnce(response({ name: "sf:status:planned" }))
      .mockResolvedValueOnce(response({}, 404))
      .mockResolvedValueOnce(response([{ name: "sf:status:planned" }]));
    vi.stubGlobal("fetch", fetchSpy);
    try {
      const gateway = createGithub(store, { mode: "live", env: { GH_TOKEN: "test-token" } });
      await expect(gateway.syncCardLabels(manifest, card)).resolves.toBe("skipped-missing");
      expect(fetchSpy.mock.calls.map(([url, options]) => [new URL(url).pathname, options.method])).toEqual([
        ["/repos/test/sample/labels/sf%3Astatus%3Aplanned", "GET"],
        ["/repos/test/sample/labels/sf%3Akind%3Abug", "GET"],
        ["/repos/test/sample/issues/9/labels", "POST"]
      ]);
      expect(JSON.parse(fetchSpy.mock.calls[2]![1].body)).toEqual({ labels: ["sf:status:planned"] });
    } finally {
      store.close();
    }
  });

  it("creates only mapped sf labels under manage", async () => {
    const manifest = structuredClone(initial);
    manifest.github.labelPolicy = "manage";
    manifest.github.labelMap.kind.bug = "sf:kind:bug";
    manifest.github.labelMap.priority.high = "other:high";
    const { store, card } = setup(manifest);
    try {
      const client = { exists: vi.fn().mockResolvedValue(false), create: vi.fn(), add: vi.fn().mockResolvedValue(["sf:kind:bug"]) };
      await expect(applyLabels(client, manifest, card)).resolves.toEqual({ state: "skipped-missing", labels: ["sf:kind:bug"] });
      expect(client.create.mock.calls).toEqual([["sf:kind:bug"]]);
      expect(client.add.mock.calls).toEqual([[9, ["sf:kind:bug"]]]);
    } finally {
      store.close();
    }
  });

  it("imports all demo issues, publishes idempotently in memory and never calls fetch", async () => {
    const manifest = parseManifest(JSON.parse(readFileSync("examples/nextjs-app.factory.config.json", "utf8")));
    const store = createStore(":memory:");
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    try {
      store.upsertProduct(manifest);
      const gateway = new DemoGithubGateway(store);
      expect(await gateway.syncProduct(manifest)).toMatchObject({ imported: 4, source: "demo" });
      expect(await gateway.syncProduct(manifest)).toMatchObject({ imported: 0, updated: 0 });
      const card = { ...store.listCards(manifest.product.slug)[0]!, id: randomUUID(), issue: null };
      const result = await gateway.publishCard(manifest, card);
      expect(await gateway.publishCard(manifest, card)).toEqual(result);
      expect(await gateway.countOpenFactoryPrs()).toBe(0);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      store.close();
    }
  });

  it("imports open REST issues, skips PRs, and preserves the local column on later syncs", async () => {
    const store = createStore(":memory:");
    store.upsertProduct(initial);
    const issue = {
      number: 4, title: "Demo issue", body: "Priority: low", html_url: "https://github.com/test/sample/issues/4",
      state: "open", labels: [{ name: "team:kind:idea" }, "team:priority:high", "team:status:planned"],
      updated_at: "2026-12-09T00:00:00.000Z"
    };
    const fetchSpy = vi.fn().mockResolvedValueOnce(response([issue, { ...issue, number: 5, pull_request: {} }]))
      .mockResolvedValueOnce(response([{ ...issue, title: "Edited" }]));
    vi.stubGlobal("fetch", fetchSpy);
    try {
      const gateway = createGithub(store, { mode: "live", env: { GH_TOKEN: "test-token" } });
      expect(await gateway.syncProduct(initial)).toMatchObject({ imported: 1, totalOpenIssues: 1, source: "github_api" });
      const card = store.findCardByIssueNumber("sample", 4)!;
      expect(card).toMatchObject({ boardId: "global", kind: "feature", priority: "high", column: "ready" });
      store.updateCard(card.id, { column: "in_review" });
      expect(await gateway.syncProduct(initial)).toMatchObject({ updated: 1 });
      expect(store.getCard(card.id)).toMatchObject({ title: "Edited", column: "in_review" });
    } finally {
      store.close();
    }
  });

  it("honours custom kind and priority mappings and ignores unknown status keys", async () => {
    const manifest = structuredClone(initial);
    manifest.github.labelMap.kind.feature = "New capability";
    manifest.github.labelMap.priority.medium = "P2";
    const { store } = setup(manifest);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(response([{
      number: 10, title: "New issue", body: "", html_url: "https://github.com/test/sample/issues/10",
      state: "open", updated_at: "2026-12-09T00:00:00.000Z",
      labels: ["NEW CAPABILITY", "p2", "team:status:constructor", "bug", "team:priority:low"]
    }])));
    try {
      const gateway = createGithub(store, { mode: "live", env: { GH_TOKEN: "test-token" } });
      await gateway.syncProduct(manifest);
      expect(store.findCardByIssueNumber("sample", 10)).toMatchObject({
        kind: "feature", priority: "medium", column: "intake"
      });
    } finally {
      store.close();
    }
  });

  it("retires a closed issue and refuses to relink its copied marker to a different issue", async () => {
    const { store, card } = setup();
    const issue = {
      number: 10, title: "New issue", body: `<!-- factory:card=${card.id} -->`,
      html_url: "https://github.com/test/sample/issues/10", state: "open",
      labels: [], updated_at: "2026-12-09T00:00:00.000Z"
    };
    const fetchSpy = vi.fn().mockResolvedValueOnce(response([issue])).mockResolvedValueOnce(response([issue]));
    vi.stubGlobal("fetch", fetchSpy);
    try {
      store.updateCard(card.id, { planApproval: "approved" });
      const gateway = createGithub(store, { mode: "live", env: { GH_TOKEN: "test-token" } });
      expect(await gateway.syncProduct(initial)).toMatchObject({ imported: 1, updated: 1 });
      expect(store.getCard(card.id)).toMatchObject({
        title: card.title, planApproval: "none", issue: { number: 9, state: "closed" }
      });
      expect(store.findCardByIssueNumber("sample", 10)?.id).not.toBe(card.id);
      expect(await gateway.syncProduct(initial)).toMatchObject({ imported: 0, updated: 0 });
    } finally {
      store.close();
    }
  });

  it("distinguishes a failed PR count from an empty review queue", async () => {
    const { store } = setup();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(response({}, 403)));
    try {
      const gateway = createGithub(store, { mode: "live", env: { GH_TOKEN: "test-token" } });
      await expect(gateway.countOpenFactoryPrs(initial)).rejects.toMatchObject({ code: "github_forbidden" });
    } finally {
      store.close();
    }
  });

  it("maps any scoped status, kind and priority labels from the demo seeds", async () => {
    const manifest = parseManifest(JSON.parse(readFileSync("examples/trello-headless.factory.config.json", "utf8")));
    const store = createStore(":memory:");
    try {
      store.upsertProduct(manifest);
      const gateway = new DemoGithubGateway(store);
      expect(await gateway.syncProduct(manifest)).toMatchObject({ imported: 4, source: "demo" });
      const byTitle = Object.fromEntries(store.listCards(manifest.product.slug).map((card) => [card.title, card]));
      expect(byTitle["Fix the dashboard chart on small screens"]).toMatchObject({ kind: "bug", priority: "high", column: "intake" });
      expect(byTitle["Preview share cards before publishing"]).toMatchObject({ kind: "feature", column: "ready" });
      expect(byTitle["Make the activity list easier to scan"]).toMatchObject({ column: "building" });
      expect(byTitle["Clarify the team invite screen"]).toMatchObject({ column: "done" });
    } finally {
      store.close();
    }
  });

  it("reads through gh without a token and without starting a shell", async () => {
    const { store } = setup();
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    vi.mocked(execFile).mockImplementation((_file, _args, _options, callback) => {
      callback(null, "[]", "");
      return {} as ReturnType<typeof execFile>;
    });
    try {
      const gateway = createGithub(store, { mode: "live", env: {} });
      await expect(gateway.listIssues(initial)).resolves.toEqual({ issues: [], source: "gh_cli" });
      expect(execFile).toHaveBeenCalledWith("gh", ["api", "repos/test/sample/issues?state=open&per_page=100"],
        expect.objectContaining({ shell: false, timeout: 10_000 }), expect.any(Function));
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      store.close();
    }
  });

  it("passes CLI writes over stdin, scrubs unrelated secrets and normalises gh HTTP errors", async () => {
    const { store, card } = setup();
    const end = vi.fn();
    const stdin = { on: vi.fn(), end };
    vi.mocked(execFile).mockImplementation((_file, args, options, callback) => {
      expect(options.env).not.toHaveProperty("ASANA_ACCESS_TOKEN");
      if (args.includes("--input")) callback(new Error("private detail"), "", "gh: denied (HTTP 403)");
      else callback(null, "[]", "");
      return { stdin } as unknown as ReturnType<typeof execFile>;
    });
    try {
      const gateway = createGithub(store, { mode: "live", env: { ASANA_ACCESS_TOKEN: "example-secret" } });
      await expect(gateway.publishCard(initial, { ...card, issue: null })).rejects.toMatchObject({
        code: "github_forbidden"
      });
      expect(JSON.parse(end.mock.calls[1]![0])).toMatchObject({ title: card.title, body: expect.stringContaining(card.body) });
      expect(vi.mocked(execFile).mock.calls[1]![1]).toEqual(["api", "repos/test/sample/issues", "--method", "POST", "--input", "-"]);
    } finally {
      store.close();
    }
  });

  it("reuses a closed issue with the factory marker without writing a second issue or labels", async () => {
    const { store, card } = setup();
    const fetchSpy = vi.fn().mockResolvedValueOnce(response([{
      number: 9, title: card.title, body: `<!-- factory:card=${card.id} -->`,
      html_url: "https://github.com/test/sample/issues/9", state: "closed",
      labels: [], updated_at: "2026-12-09T00:00:00.000Z"
    }]));
    vi.stubGlobal("fetch", fetchSpy);
    try {
      const gateway = createGithub(store, { mode: "live", env: { GH_TOKEN: "test-token" } });
      await expect(gateway.publishCard(initial, { ...card, issue: null })).resolves.toMatchObject({
        issue: { number: 9, state: "closed" }, labelSync: "read-only"
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(fetchSpy.mock.calls[0]?.[0]).toContain("state=all");
    } finally {
      store.close();
    }
  });
});
