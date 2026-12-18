import type { FactoryManifest } from "@infinite-arms/shared";
import type { BoardAdapter, FactoryStore, GithubGateway } from "../contracts.js";
import type { PendingPlanLoader } from "../orchestrator/plan-scope.js";
import { createAsanaBoardAdapter } from "./asana.js";
import { createBuiltinBoardAdapter } from "./builtin.js";
import type { ExternalBoardAdapter, RemoteBoardOptions } from "./external.js";
import { createGithubIssuesBoardAdapter } from "./github-issues.js";
import { createTrelloBoardAdapter } from "./trello.js";

export interface BoardAdapterDeps extends RemoteBoardOptions {
  store: FactoryStore;
  github: GithubGateway;
  pendingPlan?: PendingPlanLoader;
}

export function createBoardAdapter(
  manifest: FactoryManifest, deps: BoardAdapterDeps
): BoardAdapter & Partial<Pick<ExternalBoardAdapter, "hasSyncedCard">> {
  // All entry points share the same demo policy. External examples use the
  // in-memory issue feed, even if real board credentials happen to be set.
  if (deps.github.mode === "demo" && manifest.board.adapter !== "builtin") {
    return createGithubIssuesBoardAdapter(deps.store, deps.github);
  }
  switch (manifest.board.adapter) {
    case "builtin": return createBuiltinBoardAdapter(deps.store);
    case "github-issues": return createGithubIssuesBoardAdapter(deps.store, deps.github);
    case "trello": return createTrelloBoardAdapter(deps.store, deps);
    case "asana": return createAsanaBoardAdapter(deps.store, deps);
  }
}
