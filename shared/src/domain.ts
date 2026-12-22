import type { CardSupportMeta } from "./support.js";

export type LabelPolicy = "read-only" | "sync-existing" | "manage";
export type BoardAdapterKind = "builtin" | "github-issues" | "trello" | "asana";
export type CardKind = "bug" | "feature" | "chore";
export type Priority = "none" | "low" | "medium" | "high";
export type ColumnId = "intake" | "ready" | "building" | "in_review" | "done";

export const BOARD_ADAPTER_KINDS: readonly BoardAdapterKind[] = [
  "builtin",
  "github-issues",
  "trello",
  "asana"
] as const;

export interface ExternalCardRef {
  adapter: BoardAdapterKind;
  externalId: string;
  url: string | null;
}

export type ProviderId =
  | "claude"
  | "codex"
  | "tfcode"
  | "cursor"
  | "antigravity"
  | "anthropic"
  | "openai"
  | "toothfairy"
  | "openrouter"
  | "demo";

export type RouteRole = "planner" | "builder" | "reviewer";
export type RunMode = "plan" | "build" | "full";

export type RunStatus =
  | "queued"
  | "planning"
  | "planned"
  | "building"
  | "verifying"
  | "reviewing"
  | "pr_ready"
  | "failed"
  | "blocked";

export const ACTIVE_RUN_STATUSES: readonly RunStatus[] = ["queued", "planning", "building", "verifying", "reviewing"];

export function isActiveRunStatus(status: RunStatus): boolean {
  return ACTIVE_RUN_STATUSES.includes(status);
}

export type LabelSyncState =
  | "not-applicable"
  | "applied"
  | "skipped-missing"
  | "read-only";

export type PlanApprovalState = "none" | "pending" | "approved";

export interface RouteSlot {
  provider: ProviderId;
  model: string | null;
}

export type RouteConfig = Record<RouteRole, RouteSlot>;

export const COLUMN_IDS: readonly ColumnId[] = [
  "intake",
  "ready",
  "building",
  "in_review",
  "done"
] as const;

export const CARD_KINDS: readonly CardKind[] = ["bug", "feature", "chore"] as const;
export const PRIORITIES: readonly Priority[] = ["none", "low", "medium", "high"] as const;
export const PROVIDER_IDS: readonly ProviderId[] = [
  "claude",
  "codex",
  "tfcode",
  "cursor",
  "antigravity",
  "anthropic",
  "openai",
  "toothfairy",
  "openrouter",
  "demo"
] as const;

export const CLI_PROVIDER_IDS: readonly ProviderId[] = [
  "claude",
  "codex",
  "tfcode",
  "cursor",
  "antigravity"
] as const;

/** A detected API key or CLI binary may only be a discovery slot. */
export function isLiveRunner(provider: ProviderId): boolean {
  return CLI_PROVIDER_IDS.includes(provider);
}

export const API_PROVIDER_IDS: readonly ProviderId[] = [
  "anthropic",
  "openai",
  "toothfairy",
  "openrouter"
] as const;

export interface IssueLink {
  number: number;
  url: string;
  state: "open" | "closed";
  labels: string[];
  updatedAt: string;
}

/** A person's explicit decision to let one oversized saved plan revision proceed. It lifts only the size gate. */
export interface SizeException {
  /** The saved plan run this exception covers. A different plan run is not covered. */
  planRunId: string;
  grantedBy: string;
  grantedAt: string;
}

export interface Card {
  id: string;
  productSlug: string;
  boardId: string;
  column: ColumnId;
  priority: Priority;
  kind: CardKind;
  title: string;
  body: string;
  paths: string[];
  issue: IssueLink | null;
  route: RouteConfig;
  planApproval: PlanApprovalState;
  /** Original Plan Card awaiting approval or available for a retry. */
  planRunId?: string | null;
  /** Set only while it covers `planRunId`; cleared when the plan or card scope changes. */
  sizeException?: SizeException | null;
  /** Another card explicitly accepted with this plan, if any. */
  bundleCardId?: string | null;
  prUrl: string | null;
  labelSync: LabelSyncState;
  latestRunStatus: RunStatus | null;
  latestVerdict: "PASS" | "FAIL" | null;
  latestError: string | null;
  support?: CardSupportMeta | null;
  createdAt: string;
  updatedAt: string;
}

/** True when the card's size exception covers the plan revision it currently holds. */
export function sizeExceptionCovers(card: Pick<Card, "planRunId" | "sizeException">): boolean {
  return Boolean(card.sizeException && card.planRunId && card.sizeException.planRunId === card.planRunId);
}

/** Edits to scope invalidate a plan. Moving or reprioritising work does not. */
export function planInputsChanged(card: Card, patch: Partial<Card>): boolean {
  return (["title", "body", "kind", "boardId"] as const).some(
    key => patch[key] !== undefined && patch[key] !== card[key]
  ) || (patch.paths !== undefined && JSON.stringify(card.paths) !== JSON.stringify(patch.paths));
}

export type WorkerStatus = "online" | "stale" | "revoked";

export type RunLeaseState = "unclaimed" | "leased" | "cancelling" | "expired" | "lost" | "finished";

export interface RunWorkerInfo {
  workerId: string | null;
  workerName: string | null;
  leaseState: RunLeaseState;
  leaseExpiresAt: string | null;
  lastHeartbeatAgeSeconds: number | null;
  waitReason: "no_worker" | "workers_busy" | null;
}

export interface WorkerActiveRunSummary {
  id: string;
  cardId: string;
  productSlug: string;
  status: RunStatus;
  leaseExpiresAt: string | null;
}

export interface Run {
  id: string;
  cardId: string;
  productSlug: string;
  mode: RunMode;
  dryRun: boolean;
  publishPr?: boolean;
  branchPushed?: boolean;
  status: RunStatus;
  route: RouteConfig;
  branch: string;
  worktree: string;
  baseSha: string;
  headSha: string | null;
  planDigest?: string | null;
  prUrl: string | null;
  verdict: "PASS" | "FAIL" | null;
  error: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
  remote?: boolean;
  worker?: RunWorkerInfo | null;
}

export type ArtifactName = "plan" | "diff" | "verification" | "verdict" | "pr_preview";

export interface RunArtifacts {
  plan: boolean;
  diff: boolean;
  verification: boolean;
  verdict: boolean;
  pr_preview: boolean;
}

export interface BoardClausePathPrefix {
  pathPrefix: string;
}
export interface BoardClauseLabel {
  label: string;
}
export interface BoardClauseKind {
  kind: CardKind;
}
export interface BoardClauseTitle {
  titleIncludes: string;
}

export type BoardClause =
  | BoardClausePathPrefix
  | BoardClauseLabel
  | BoardClauseKind
  | BoardClauseTitle;

export type BoardFilter =
  | { match: "all" }
  | { any: BoardClause[] };

export interface BoardDef {
  id: string;
  name: string;
  builtin?: boolean;
  filter: BoardFilter;
  verify: string[];
}

export interface BoardWithCounts extends BoardDef {
  counts: Record<ColumnId, number>;
  total: number;
}

export interface ProviderHealth {
  id: ProviderId;
  label: string;
  kind: "cli" | "api" | "demo";
  state: "ready" | "missing";
  detail: string;
  authMode: "subscription" | "api_key" | "demo";
  supportsWrite: boolean;
  readOnlyEnforced: boolean;
}

export function cardMatchesBoard(card: Card, board: BoardDef): boolean {
  if ("match" in board.filter && board.filter.match === "all") {
    return true;
  }
  if (card.boardId === board.id) {
    return true;
  }
  if ("any" in board.filter) {
    const labels = card.issue?.labels ?? [];
    for (const clause of board.filter.any) {
      if ("pathPrefix" in clause) {
        if (card.paths.some((p) => p.startsWith(clause.pathPrefix))) {
          return true;
        }
      } else if ("label" in clause) {
        if (labels.includes(clause.label)) {
          return true;
        }
      } else if ("kind" in clause) {
        if (card.kind === clause.kind) {
          return true;
        }
      } else if ("titleIncludes" in clause) {
        const needle = clause.titleIncludes.toLowerCase();
        if (
          card.title.toLowerCase().includes(needle) ||
          card.body.toLowerCase().includes(needle)
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

export function slugify(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

/**
 * Underlying vendor identity for independent review enforcement.
 * Ensures builder and critic never share the same underlying model vendor silently.
 */
export function canonicalVendor(provider: ProviderId): string {
  switch (provider) {
    case "claude":
    case "anthropic":
      return "anthropic";
    case "codex":
    case "openai":
      return "openai";
    case "tfcode":
    case "toothfairy":
      return "toothfairy";
    case "cursor":
      return "cursor";
    case "antigravity":
      return "google";
    case "openrouter":
      return "openrouter";
    case "demo":
      return "demo";
  }
}
