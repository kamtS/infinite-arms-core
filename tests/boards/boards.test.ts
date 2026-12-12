import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildDefaultManifest, type FactoryManifest, type Run } from "@infinite-arms/shared";
import {
  createAsanaBoardAdapter, createBoardAdapter, createBuiltinBoardAdapter, createGithubIssuesBoardAdapter,
  createTrelloBoardAdapter, runDaemonTick, startDaemon
} from "../../server/src/boards/index.js";
import type { FactoryStore, GithubGateway, Orchestrator, RunEventRecord, StartRunOptions } from "../../server/src/contracts.js";
import { createStore } from "../../server/src/store/db.js";

const env = {
  TRELLO_API_KEY: "fake-board-key",
  TRELLO_API_TOKEN: "fake-board-token",
  ASANA_ACCESS_TOKEN: "fake-project-token"
};
const result = {
  status: "pr_ready", verdict: "PASS", prUrl: "https://github.com/example/project/pull/42",
  summary: "Raw runner output must stay local."
} as const;
const approverError = "No board.approvers configured; refusing unattended approval.";

function manifestFor(adapter: FactoryManifest["board"]["adapter"], approvers = ["review-owner"]): FactoryManifest {
  const manifest = buildDefaultManifest({
    slug: "sample-project", name: "Sample Project", repo: "example/project",
    checkout: "/example/project", defaultBranch: "main"
  });
  return {
    ...manifest,
    board: {
      ...manifest.board,
      adapter,
      externalId: ["trello", "asana"].includes(adapter) ? "sample-board" : null,
      approvers,
      autoPlanIntake: true,
      columnMap: { ...manifest.board.columnMap, intake: "Requests", ready: "Approved" }
    }
  };
}

function gateway(): GithubGateway {
  return {
    mode: "live",
    listIssues: vi.fn(),
    publishCard: vi.fn(),
    countOpenFactoryPrs: vi.fn(),
    syncProduct: vi.fn(async () => ({
      imported: 0, updated: 0, totalOpenIssues: 0, syncedAt: "2026-01-01T00:00:00.000Z", source: "github_api" as const
    })),
    syncCardLabels: vi.fn(async () => "applied" as const)
  };
}

const destinations = [
  { id: "requests", name: "REQUESTS" },
  { id: "ready", name: "approved" },
  { id: "review", name: "In Review" },
  { id: "other", name: "Unmapped" }
];

function trelloRemote() {
  const card = { id: "card-7", name: "Clarify the help text", desc: "Explain how to save changes.", idList: "requests" };
  const actions: object[] = [];
  const comments: string[] = [];
  const controls = { failNextComment: false };
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    expect(url.origin).toBe("https://api.trello.com");
    expect(new Headers(init?.headers).get("Authorization")).toBe(
      'OAuth oauth_consumer_key="fake-board-key", oauth_token="fake-board-token"'
    );
    expect(url.search).not.toContain(env.TRELLO_API_TOKEN);
    if (url.pathname === "/1/boards/sample-board/lists") return Response.json(destinations);
    if (url.pathname === "/1/boards/sample-board/cards") {
      expect(url.searchParams.get("filter")).toBe("open");
      return Response.json([card, { ...card, id: "archived", closed: true }]);
    }
    if (url.pathname === "/1/cards/card-7/actions") {
      expect(url.searchParams.get("filter")).toBe("updateCard:idList,updateCard:name,updateCard:desc,commentCard");
      expect(url.searchParams.get("limit")).toBe("25");
      return Response.json(actions);
    }
    if (url.pathname === "/1/cards/card-7/actions/comments" && init?.method === "POST") {
      if (controls.failNextComment) {
        controls.failNextComment = false;
        return new Response("sensitive remote error body", { status: 503 });
      }
      const text = JSON.parse(String(init.body)).text;
      comments.push(text);
      actions.unshift(trelloComment("factory", text));
      return Response.json({});
    }
    if (url.pathname === "/1/cards/card-7" && init?.method === "PUT") {
      card.idList = JSON.parse(String(init.body)).idList;
      return Response.json(card);
    }
    throw new Error(`Unexpected Trello request to ${url.pathname}`);
  });
  return { card, actions, comments, controls, fetchImpl };
}

function trelloComment(username: string, text: string) {
  return { type: "commentCard", memberCreator: { username }, data: { text } };
}

function asanaRemote() {
  const task = { gid: "task-7", name: "Improve the status message", notes: "Use plain language.", completed: false };
  const state = { section: "requests" };
  const stories: object[] = [];
  const comments: string[] = [];
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname.replace(/^\/api\/1\.0/, "");
    expect(url.origin).toBe("https://app.asana.com");
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer fake-project-token");
    if (path === "/projects/sample-board/sections") {
      return Response.json({ data: destinations.map(({ id, name }) => ({ gid: id, name })) });
    }
    if (/^\/sections\/[^/]+\/tasks$/.test(path)) {
      expect(url.searchParams.get("opt_fields")).toBe("name,notes,completed,permalink_url");
      const data = path === `/sections/${state.section}/tasks` ? [task, { ...task, gid: "closed", completed: true }] : [];
      return Response.json({ data });
    }
    if (path === "/tasks/task-7/stories" && init?.method === "GET") {
      const fields = url.searchParams.get("opt_fields")?.split(",");
      expect(fields).toEqual(expect.arrayContaining(["type", "text", "created_by.email", "created_by.gid", "resource_subtype", "new_section.gid"]));
      if (stories.length > 1 && !url.searchParams.has("offset")) {
        return Response.json({ data: stories.slice(0, 1), next_page: { offset: "next-story" } });
      }
      const data = url.searchParams.get("offset") === "next-story" ? stories.slice(1) : stories;
      return Response.json({ data });
    }
    if (path === "/tasks/task-7/stories" && init?.method === "POST") {
      const text = JSON.parse(String(init.body)).data.text;
      comments.push(text);
      stories.push({ resource_subtype: "comment_added", created_by: { gid: "factory" }, text });
      return Response.json({ data: {} }, { status: 201 });
    }
    if (path === "/sections/review/addTask" && init?.method === "POST") {
      expect(JSON.parse(String(init.body))).toEqual({ data: { task: task.gid } });
      state.section = "review";
      return Response.json({ data: {} });
    }
    throw new Error(`Unexpected Asana request to ${path}`);
  });
  return { task, state, stories, comments, fetchImpl };
}

let store: FactoryStore;
beforeEach(() => { store = createStore(":memory:"); });
afterEach(() => {
  store.close();
  vi.useRealTimers();
});

function provision(manifest: FactoryManifest) {
  store.upsertProduct(manifest);
  return manifest;
}

function firstCard(manifest: FactoryManifest) {
  const card = store.listCards(manifest.product.slug)[0];
  if (!card) throw new Error("Expected the adapter to import a card.");
  return card;
}

function localCard(manifest: FactoryManifest, column: "ready" | "done") {
  return store.createCard({
    id: column, productSlug: manifest.product.slug, boardId: "global", column,
    title: "Update the copy", body: "", kind: "chore", priority: "none", paths: [],
    issue: null, route: manifest.route, labelSync: "not-applicable"
  });
}

describe("local and GitHub Issues boards", () => {
  it("counts only open local cards and uses stored manual approval", async () => {
    const manifest = provision(manifestFor("builtin"));
    const ready = localCard(manifest, "ready");
    localCard(manifest, "done");
    const adapter = createBuiltinBoardAdapter(store);
    expect(await adapter.syncCards(manifest)).toMatchObject({
      imported: 0, updated: 0, totalOpenIssues: 1, source: "builtin"
    });
    expect(await adapter.checkApproval(manifest, ready)).toMatchObject({ approved: false });
    expect(await adapter.checkApproval(manifest, { ...ready, planApproval: "approved" })).toMatchObject({ approved: true });
  });

  it.each(["trello", "asana"] as const)("routes %s to the issue simulator in demo mode", async (kind) => {
    const manifest = provision(manifestFor(kind));
    const github = { ...gateway(), mode: "demo" as const };
    const fetchImpl = vi.fn<typeof fetch>();
    const adapter = createBoardAdapter(manifest, { store, github, fetchImpl, env });
    await adapter.syncCards(manifest);
    expect(github.syncProduct).toHaveBeenCalledWith(manifest);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("delegates GitHub sync and permitted moves, and records results locally", async () => {
    const manifest = provision(manifestFor("github-issues"));
    const card = localCard(manifest, "ready");
    const github = gateway();
    const adapter = createGithubIssuesBoardAdapter(store, github);
    expect(await adapter.syncCards(manifest)).toMatchObject({ source: "github_api" });
    expect(github.syncProduct).toHaveBeenCalledWith(manifest);
    await adapter.postPlanCard(manifest, card, "Plan");
    await adapter.moveCard(manifest, card, "in_review");
    expect(github.syncCardLabels).not.toHaveBeenCalled();
    const writable = { ...manifest, github: { ...manifest.github, labelPolicy: "sync-existing" as const } };
    await adapter.moveCard(writable, card, "in_review");
    expect(github.syncCardLabels).toHaveBeenCalledWith(writable, expect.objectContaining({ column: "in_review" }));
    expect(store.getCard(card.id)?.labelSync).toBe("applied");
    await adapter.postResult(writable, card, result);
    expect(store.listActivity(manifest.product.slug, "")[0]).toMatchObject({
      kind: "run_finished", runStatus: "pr_ready", verdict: "PASS", prUrl: result.prUrl
    });
  });
});

describe("Trello board", () => {
  it("imports open cards, retains identity on edits, and strips markers supplied in remote descriptions", async () => {
    const manifest = provision(manifestFor("trello"));
    const remote = trelloRemote();
    remote.card.desc += "\n<!-- infinite-arms:trello=unrelated -->";
    const adapter = createBoardAdapter(manifest, { store, github: gateway(), env, fetchImpl: remote.fetchImpl });

    expect(await adapter.syncCards(manifest)).toMatchObject({
      imported: 1, updated: 0, totalOpenIssues: 1, source: "trello"
    });
    const card = firstCard(manifest);
    expect(card).toMatchObject({ column: "intake", body: "<!-- infinite-arms:trello=card-7 -->\n\nExplain how to save changes." });
    expect(await adapter.syncCards(manifest)).toMatchObject({ imported: 0, updated: 0 });
    store.updateCard(card.id, { planApproval: "pending" });
    remote.card.idList = "ready";
    remote.card.name = "Clarify the save confirmation";
    expect(await adapter.syncCards(manifest)).toMatchObject({ imported: 0, updated: 1 });
    expect(firstCard(manifest)).toMatchObject({
      id: card.id, column: "ready", title: remote.card.name, planApproval: "none"
    });
    expect(store.listCards(manifest.product.slug)).toHaveLength(1);
  });

  it("posts a capped plain-English Plan Card, moves to the configured list, and posts a concise result", async () => {
    const manifest = provision(manifestFor("trello"));
    const remote = trelloRemote();
    const adapter = createTrelloBoardAdapter(store, { env, fetchImpl: remote.fetchImpl });
    await adapter.syncCards(manifest);
    const card = firstCard(manifest);

    await adapter.postPlanCard(manifest, card,
      `# Plan Card\n\n## Plain-English Summary\nConfirm that changes are saved.\n\nSize: S\n${env.TRELLO_API_TOKEN}\n---\n## Technical Plan\nPrivate output.`
    );
    expect(remote.comments[0]).toContain("<!-- infinite-arms:plan -->");
    expect(remote.comments[0]).toContain("Confirm that changes are saved.\n\nSize: S");
    expect(remote.comments[0]).not.toContain("Private output.");
    expect(remote.comments[0]).not.toContain(env.TRELLO_API_TOKEN);
    await adapter.postPlanCard(manifest, card, "x".repeat(16_000));
    expect(remote.comments[1]?.length).toBeLessThanOrEqual(14_000);
    await adapter.moveCard(manifest, card, "in_review");
    expect(remote.card.idList).toBe("review");
    await adapter.postResult(manifest, card, { ...result, prUrl: `${result.prUrl}?secret=omit-me` });
    expect(remote.comments[2]).toContain("Critic verdict: PASS");
    expect(remote.comments[2]).toContain(result.prUrl);
    expect(remote.comments[2]).not.toContain("omit-me");
    expect(remote.comments[2]).not.toContain(result.summary);
  });

  it("keeps malformed plans local when the expected summary is missing or empty", async () => {
    const manifest = provision(manifestFor("trello"));
    const remote = trelloRemote();
    const adapter = createTrelloBoardAdapter(store, { env, fetchImpl: remote.fetchImpl });
    await adapter.syncCards(manifest);
    const card = { ...firstCard(manifest), planRunId: "plan-1" };
    for (const markdown of ["## Technical Plan\nDetails", "## Plain-English Summary\n\n## Technical Plan\nDetails", "Unstructured output"]) {
      await expect(adapter.postPlanCard(manifest, card, markdown)).rejects.toThrow("Generate a fresh Plan Card.");
    }
    expect(remote.comments).toHaveLength(0);
  });

  it("requires an allowlisted username and an exact approval command or Ready destination", async () => {
    const manifest = provision(manifestFor("trello"));
    const remote = trelloRemote();
    const adapter = createTrelloBoardAdapter(store, { env, fetchImpl: remote.fetchImpl });
    await adapter.syncCards(manifest);
    const card = firstCard(manifest);
    manifest.rules.requirePlanApproval = false;
    remote.actions.unshift(
      trelloComment("visitor", "/approve"),
      trelloComment("review-owner", "approved last week"),
      { type: "updateCard", memberCreator: { username: "visitor", fullName: "review-owner" }, data: { listAfter: { id: "ready" } } },
      { type: "updateCard", memberCreator: { username: "review-owner" }, data: { listAfter: { id: "review", name: "Approved" } } }
    );
    expect(await adapter.checkApproval(manifest, card)).toMatchObject({ approved: false });
    remote.actions.unshift(trelloComment("REVIEW-OWNER", "/approve please"));
    expect(await adapter.checkApproval(manifest, card)).toMatchObject({ approved: true, approver: "REVIEW-OWNER" });
    remote.actions.shift();
    remote.actions.unshift({
      type: "updateCard", memberCreator: { username: "Review-Owner" }, data: { listAfter: { id: "ready" } }
    });
    expect(await adapter.checkApproval(manifest, card)).toMatchObject({ approved: true, approver: "Review-Owner" });
    remote.actions.unshift({
      type: "updateCard", memberCreator: { username: "visitor" }, data: { listAfter: { id: "ready" } }
    });
    expect(await adapter.checkApproval(manifest, card)).toMatchObject({ approved: false });

    remote.fetchImpl.mockClear();
    const closed = { ...manifest, board: { ...manifest.board, approvers: [] } };
    expect(await adapter.checkApproval(closed, card)).toEqual({
      approved: false, approver: null, reason: approverError
    });
    expect(remote.fetchImpl).not.toHaveBeenCalled();
  });

  it("reports missing credentials and keeps transport failures free of credential or response text", async () => {
    const manifest = provision(manifestFor("trello"));
    const fetchImpl = vi.fn<typeof fetch>(async () => { throw new Error(env.TRELLO_API_TOKEN); });
    await expect(createTrelloBoardAdapter(store, { env: {}, fetchImpl }).syncCards(manifest))
      .rejects.toThrow("Trello requires TRELLO_API_KEY and TRELLO_API_TOKEN.");
    expect(fetchImpl).not.toHaveBeenCalled();
    await expect(createTrelloBoardAdapter(store, { env, fetchImpl }).syncCards(manifest))
      .rejects.toThrow(/^Trello request failed\.$/);
  });
});

describe("Asana board", () => {
  it("imports open tasks idempotently, posts stories and moves the task to the configured section", async () => {
    const manifest = provision(manifestFor("asana"));
    const remote = asanaRemote();
    const adapter = createAsanaBoardAdapter(store, { env, fetchImpl: remote.fetchImpl });
    expect(await adapter.syncCards(manifest)).toMatchObject({
      imported: 1, updated: 0, totalOpenIssues: 1, source: "asana"
    });
    const card = firstCard(manifest);
    expect(card).toMatchObject({ column: "intake", body: "<!-- infinite-arms:asana=task-7 -->\n\nUse plain language." });
    expect(await adapter.syncCards(manifest)).toMatchObject({ imported: 0, updated: 0 });
    remote.task.notes = "Keep the message under two sentences.";
    remote.state.section = "ready";
    expect(await adapter.syncCards(manifest)).toMatchObject({ imported: 0, updated: 1 });
    expect(firstCard(manifest)).toMatchObject({ id: card.id, column: "ready", body: expect.stringContaining(remote.task.notes) });

    await adapter.postPlanCard(manifest, card, "Make the status message easier to understand.");
    expect(remote.comments[0]).toContain("Make the status message easier to understand.");
    await adapter.moveCard(manifest, card, "in_review");
    expect(remote.state.section).toBe("review");
    await adapter.postResult(manifest, card, result);
    expect(remote.comments[1]).toContain(result.prUrl);
    expect(remote.comments[1]).toContain("Critic verdict: PASS");
    expect(remote.comments[1]).not.toContain(result.summary);
  });

  it("checks paginated stories for allowlisted email or GID and verifies the exact Ready section", async () => {
    const manifest = provision(manifestFor("asana", ["OWNER@example.com", "901"]));
    const remote = asanaRemote();
    const adapter = createAsanaBoardAdapter(store, { env, fetchImpl: remote.fetchImpl });
    await adapter.syncCards(manifest);
    const card = firstCard(manifest);
    manifest.rules.requirePlanApproval = false;
    remote.stories.push(
      { resource_subtype: "comment_added", text: "/approve", created_by: { gid: "902", name: "owner@example.com" } },
      { resource_subtype: "section_changed", text: 'Moved to "Approved"', new_section: { gid: "review" }, created_by: { gid: "901" } },
      { resource_subtype: "section_changed", text: 'Moved to "Approved"', new_section: { gid: "ready" }, created_by: { gid: "902" } }
    );
    expect(await adapter.checkApproval(manifest, card)).toMatchObject({ approved: false });
    remote.stories.push({ type: "comment", text: "approve this plan", created_by: { email: "owner@example.com" } });
    expect(await adapter.checkApproval(manifest, card)).toMatchObject({ approved: true, approver: "owner@example.com" });
    remote.stories.pop();
    remote.stories.push({ resource_subtype: "section_changed", new_section: { gid: "ready" }, created_by: { gid: "901" } });
    expect(await adapter.checkApproval(manifest, card)).toMatchObject({ approved: true, approver: "901" });

    remote.fetchImpl.mockClear();
    const closed = { ...manifest, board: { ...manifest.board, approvers: [] } };
    expect(await adapter.checkApproval(closed, card)).toEqual({
      approved: false, approver: null, reason: approverError
    });
    expect(remote.fetchImpl).not.toHaveBeenCalled();
    await expect(createAsanaBoardAdapter(store, { env: {}, fetchImpl: remote.fetchImpl }).syncCards(manifest))
      .rejects.toThrow("Asana requires ASANA_ACCESS_TOKEN.");
  });
});

function orchestratorForTest(buildStatuses: Run["status"][] = [], planStatuses: Run["status"][] = []): Orchestrator {
  const listeners = new Map<string, (event: RunEventRecord) => void>();
  let sequence = 0;
  return {
    startRun: vi.fn(async (cardId: string, options?: StartRunOptions) => {
      const card = store.getCard(cardId)!;
      const mode = options?.mode ?? "full";
      if (mode === "build") expect(card.planApproval).toBe("approved");
      const createdAt = new Date().toISOString();
      const run = store.createRun({
        id: `run-${++sequence}`, cardId, productSlug: card.productSlug,
        mode, status: "queued", dryRun: options?.dryRun ?? true, route: card.route,
        branch: "", baseSha: "", worktree: "", headSha: null, error: null, verdict: null,
        prUrl: null, startedAt: createdAt, createdAt, finishedAt: null
      });
      setImmediate(() => {
        const status = mode === "plan" ? planStatuses.shift() ?? "planned" : buildStatuses.shift() ?? "pr_ready";
        store.updateRun(run.id, {
          status, finishedAt: new Date().toISOString(),
          ...(status === "pr_ready" && { verdict: "PASS", prUrl: options?.publishPr ? result.prUrl : null })
        });
        if (status === "planned") store.updateCard(cardId, { planApproval: "pending", planRunId: run.id });
        else if (mode === "build" && status !== "pr_ready") store.updateCard(cardId, { planApproval: "pending" });
        const event = store.appendRunEvent(run.id, "done", { status });
        listeners.get(run.id)?.(event);
      });
      return run;
    }),
    subscribe: vi.fn((id, listener) => {
      listeners.set(id, listener);
      return () => { listeners.delete(id); };
    }),
    readArtifact: vi.fn(() => "## Plain-English Summary\nExplain how to save changes."),
    getRunArtifacts: vi.fn(),
    cancelRun: vi.fn(() => false)
  };
}

function trelloDaemon(statuses: Run["status"][] = [], planStatuses: Run["status"][] = []) {
  const manifest = provision(manifestFor("trello"));
  const remote = trelloRemote();
  const orchestrator = orchestratorForTest(statuses, planStatuses);
  const deps = { manifests: [manifest], store, github: gateway(), orchestrator, env, fetchImpl: remote.fetchImpl };
  return { manifest, remote, orchestrator, deps };
}

describe("headless daemon", () => {
  it("plans intake, rejects a visitor despite local approval, builds after remote approval, and posts the result", async () => {
    const { manifest, remote, orchestrator, deps } = trelloDaemon();

    expect(await runDaemonTick(deps)).toEqual({ synced: 1, planned: 1, built: 0, skipped: 0, errors: [] });
    const card = firstCard(manifest);
    expect(card.planApproval).toBe("pending");
    expect(remote.comments[0]).toContain("Explain how to save changes.");
    expect(orchestrator.startRun).toHaveBeenCalledTimes(1);

    remote.card.idList = "ready";
    remote.actions.unshift(trelloComment("visitor", "/approve"));
    store.updateCard(card.id, { planApproval: "approved" });
    expect(await runDaemonTick(deps)).toMatchObject({ built: 0, skipped: 1 });
    expect(orchestrator.startRun).toHaveBeenCalledTimes(1);

    store.updateCard(card.id, { planApproval: "pending" });
    remote.actions.unshift(trelloComment("review-owner", "/approve"));
    expect(await runDaemonTick(deps)).toMatchObject({ built: 1, errors: [] });
    expect(orchestrator.startRun).toHaveBeenLastCalledWith(card.id, { mode: "build", dryRun: true, publishPr: false });
    expect(store.getCard(card.id)).toMatchObject({ planApproval: "approved", column: "in_review" });
    expect(remote.card.idList).toBe("review");
    expect(remote.comments[1]).toContain("Critic verdict: PASS");
    expect(remote.comments[1]).not.toContain("Draft PR");
    expect(await runDaemonTick(deps)).toMatchObject({ planned: 0, built: 0, errors: [] });
    expect(orchestrator.startRun).toHaveBeenCalledTimes(2);
    expect(remote.comments).toHaveLength(2);
  });

  it("stops polling a failed planner until the Intake request changes", async () => {
    const { remote, orchestrator, deps } = trelloDaemon([], ["failed"]);
    expect(await runDaemonTick(deps)).toMatchObject({ planned: 0, errors: [expect.stringContaining("Plan failed")] });
    expect(await runDaemonTick(deps)).toMatchObject({ planned: 0, skipped: 1, errors: [] });
    expect(orchestrator.startRun).toHaveBeenCalledTimes(1);
    remote.card.desc = "Try a shorter message.";
    expect(await runDaemonTick(deps)).toMatchObject({ planned: 1, errors: [] });
    expect(remote.comments).toHaveLength(1);
  });

  it("delivers a manually retried Intake plan once and accepts approval of the new plan", async () => {
    const { manifest, remote, orchestrator, deps } = trelloDaemon([], ["blocked"]);
    await runDaemonTick(deps);
    await orchestrator.startRun(firstCard(manifest).id, { mode: "plan" });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(await runDaemonTick(deps)).toMatchObject({ planned: 1, errors: [] });
    expect(await runDaemonTick(deps)).toMatchObject({ planned: 0, errors: [] });
    expect(remote.comments).toHaveLength(1);
    remote.card.idList = "ready";
    remote.actions.unshift(trelloComment("review-owner", "/approve"));
    expect(await runDaemonTick(deps)).toMatchObject({ built: 1, errors: [] });
  });

  it("rejects Ready cards with missing or superseded plans, even with a trusted approval", async () => {
    const { manifest, remote, orchestrator, deps } = trelloDaemon();
    remote.card.idList = "ready";
    remote.actions.unshift(trelloComment("review-owner", "/approve"));
    expect(await runDaemonTick(deps)).toMatchObject({ built: 0, skipped: 1 });
    expect(firstCard(manifest).planApproval).toBe("none");

    remote.card.idList = "requests";
    expect(await runDaemonTick(deps)).toMatchObject({ planned: 1 });
    remote.card.idList = "ready";
    expect(await runDaemonTick(deps)).toMatchObject({ built: 0, skipped: 1 });
    remote.actions.unshift(trelloComment("factory", "<!-- infinite-arms:plan=other -->"));
    remote.actions.unshift(trelloComment("review-owner", "/approve"));
    expect(await runDaemonTick(deps)).toMatchObject({ built: 0, skipped: 1 });
    expect(orchestrator.startRun).toHaveBeenCalledTimes(1);
  });

  it("checks the latest Asana transition and the current plan across story pages", async () => {
    const manifest = provision(manifestFor("asana", ["901"]));
    const remote = asanaRemote();
    const orchestrator = orchestratorForTest();
    const deps = { manifests: [manifest], store, github: gateway(), orchestrator, env, fetchImpl: remote.fetchImpl };
    expect(await runDaemonTick(deps)).toMatchObject({ planned: 1 });
    remote.state.section = "ready";
    const move = (gid: string) => ({ resource_subtype: "section_changed", new_section: { gid: "ready" }, created_by: { gid } });
    remote.stories.push(move("901"), move("902"));
    expect(await runDaemonTick(deps)).toMatchObject({ built: 0, skipped: 1 });
    remote.stories.push(move("901"));
    expect(await runDaemonTick(deps)).toMatchObject({ built: 1, errors: [] });
    expect(remote.state.section).toBe("review");
  });

  it("does not resurrect a stale plan when retrying delivery after a card edit", async () => {
    const { manifest, remote, deps } = trelloDaemon();
    remote.controls.failNextComment = true;
    expect((await runDaemonTick(deps)).errors).toHaveLength(1);
    remote.card.idList = "ready";
    remote.card.desc = "Replace the entire workflow.";
    remote.actions.unshift(trelloComment("review-owner", "/approve"));
    expect(await runDaemonTick(deps)).toMatchObject({ built: 0, planned: 0, skipped: 1 });
    expect(remote.comments).toHaveLength(0);
    expect(firstCard(manifest)).toMatchObject({ planRunId: null, planApproval: "none" });
  });

  it("does not attach a delayed build result to a repurposed card", async () => {
    const { remote, orchestrator, deps } = trelloDaemon();
    await runDaemonTick(deps);
    remote.card.idList = "ready";
    remote.actions.unshift(trelloComment("review-owner", "/approve"));
    remote.controls.failNextComment = true;
    expect((await runDaemonTick(deps)).errors).toHaveLength(1);
    remote.card.name = "Completely different request";
    expect(await runDaemonTick(deps)).toMatchObject({ built: 0, errors: [expect.stringContaining("Skipped stale")] });
    expect(await runDaemonTick(deps)).toMatchObject({ built: 0, errors: [] });
    expect(remote.comments).toHaveLength(1);
    expect(orchestrator.startRun).toHaveBeenCalledTimes(2);
  });

  it("invalidates approval if the local request changes while reading history", async () => {
    const manifest = provision(manifestFor("trello"));
    const remote = trelloRemote();
    const orchestrator = orchestratorForTest();
    const fetchImpl: typeof fetch = async (input, init) => {
      if (new URL(String(input)).pathname.endsWith("/actions")) {
        store.updateCard(firstCard(manifest).id, { title: "New request" });
      }
      return remote.fetchImpl(input, init);
    };
    const deps = { manifests: [manifest], store, github: gateway(), orchestrator, env, fetchImpl };
    await runDaemonTick(deps);
    remote.card.idList = "ready";
    remote.actions.unshift(trelloComment("review-owner", "/approve"));
    expect(await runDaemonTick(deps)).toMatchObject({ built: 0, skipped: 1 });
    expect(firstCard(manifest)).toMatchObject({ title: "New request", planRunId: null, planApproval: "none" });
  });

  it.each(["blocked", "failed"] as const)("requires fresh approval after a %s build and only moves successful work", async (status) => {
    const { remote, orchestrator, deps } = trelloDaemon([status, "pr_ready"]);
    await runDaemonTick(deps);
    remote.card.idList = "ready";
    remote.actions.unshift(trelloComment("review-owner", "/approve"));
    expect(await runDaemonTick(deps)).toMatchObject({ built: 0, errors: [expect.stringContaining(status)] });
    expect(remote.card.idList).toBe("ready");
    expect(remote.comments[1]).toContain(`Build status: ${status}`);
    expect(await runDaemonTick(deps)).toMatchObject({ built: 0, skipped: 1, errors: [] });
    expect(orchestrator.startRun).toHaveBeenCalledTimes(2);
    remote.actions.unshift(trelloComment("review-owner", "/approve"));
    expect(await runDaemonTick(deps)).toMatchObject({ built: 1, errors: [] });
    expect(remote.card.idList).toBe("review");
    expect(orchestrator.startRun).toHaveBeenCalledTimes(3);
  });

  it("retries failed board deliveries without rerunning work and requires both publishing flags", async () => {
    const { manifest, remote, orchestrator, deps } = trelloDaemon();

    remote.controls.failNextComment = true;
    const failedPlan = await runDaemonTick(deps);
    expect(failedPlan.errors).toEqual([expect.stringContaining("Trello request failed (HTTP 503).")]);
    expect(failedPlan.errors[0]).not.toContain("sensitive remote error body");
    expect(remote.comments).toHaveLength(0);
    expect(await runDaemonTick(deps)).toMatchObject({ planned: 1, errors: [] });
    expect(orchestrator.startRun).toHaveBeenCalledTimes(1);

    remote.card.idList = "ready";
    remote.actions.unshift(trelloComment("review-owner", "approve"));
    remote.controls.failNextComment = true;
    expect(await runDaemonTick({ ...deps, publishPr: true, dryRun: false })).toMatchObject({ built: 0 });
    expect(orchestrator.startRun).toHaveBeenLastCalledWith(firstCard(manifest).id, { mode: "build", dryRun: false, publishPr: true });
    expect(await runDaemonTick(deps)).toMatchObject({ built: 1, errors: [] });
    expect(remote.comments[1]).toContain(result.prUrl);
    expect(remote.fetchImpl.mock.calls.filter(([, init]) => init?.method === "PUT")).toHaveLength(1);
    expect(orchestrator.startRun).toHaveBeenCalledTimes(2);
  });

  it.each([{ publishPr: true }, { dryRun: false }])("keeps a build dry with a single publishing flag", async (flags) => {
    const manifest = provision(manifestFor("builtin"));
    const card = localCard(manifest, "ready");
    store.updateCard(card.id, { planApproval: "approved" });
    const orchestrator = orchestratorForTest();
    await runDaemonTick({ manifests: [manifest], store, github: gateway(), orchestrator, ...flags });
    expect(orchestrator.startRun).toHaveBeenCalledWith(card.id, { mode: "build", dryRun: true, publishPr: false });
  });

  it("does not run cards that disappeared from the remote board", async () => {
    const manifest = provision(manifestFor("trello"));
    const remote = trelloRemote();
    const adapter = createTrelloBoardAdapter(store, { env, fetchImpl: remote.fetchImpl });
    await adapter.syncCards(manifest);
    remote.card.idList = "other";
    const orchestrator = orchestratorForTest();
    const summary = await runDaemonTick({
      manifests: [manifest], store, github: gateway(), orchestrator, env, fetchImpl: remote.fetchImpl
    });
    expect(summary).toMatchObject({ synced: 1, planned: 0, built: 0, errors: [] });
    expect(orchestrator.startRun).not.toHaveBeenCalled();
  });

  it("polls on schedule, skips overlapping ticks, and stops on abort", async () => {
    vi.useFakeTimers();
    const manifest = provision(manifestFor("github-issues"));
    manifest.board.pollIntervalSeconds = 10;
    const github = gateway();
    let finishSync!: (result: Awaited<ReturnType<GithubGateway["syncProduct"]>>) => void;
    vi.mocked(github.syncProduct).mockImplementationOnce(() => new Promise((resolve) => { finishSync = resolve; }));
    const controller = new AbortController();
    const stop = startDaemon({
      manifests: [manifest], store, github, orchestrator: orchestratorForTest(), signal: controller.signal
    });
    expect(github.syncProduct).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(github.syncProduct).toHaveBeenCalledTimes(1);
    finishSync({ imported: 0, updated: 0, totalOpenIssues: 0, syncedAt: "", source: "github_api" });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(github.syncProduct).toHaveBeenCalledTimes(2);
    controller.abort();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(github.syncProduct).toHaveBeenCalledTimes(2);
    stop();
  });
});
