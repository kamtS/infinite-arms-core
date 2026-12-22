import { canonicalVendor, isActiveRunStatus } from "@infinite-arms/shared";
import type {
  BoardAdapterKind,
  Card,
  CardKind,
  ColumnId,
  LabelPolicy,
  Priority,
  ProviderId,
  RouteConfig,
  RouteRole,
  Run,
  RunStatus,
  WorkerStatus,
  WorkerSummary
} from "@infinite-arms/shared";

const OPERATOR_COLUMNS: Record<ColumnId, string> = {
  intake: "Intake",
  ready: "Ready",
  building: "Building",
  in_review: "In review",
  done: "Done"
};

const CLIENT_COLUMNS: Record<ColumnId, string> = {
  intake: "Not started",
  ready: "Ready",
  building: "Being built",
  in_review: "In review",
  done: "Done"
};

const COLUMN_HINTS: Record<ColumnId, string> = {
  intake: "New, not scheduled",
  ready: "Agreed, not started",
  building: "Factory is in the repo",
  in_review: "Critic or a pull request",
  done: "Closed"
};

export function columnLabel(id: ColumnId, clientView: boolean): string {
  return clientView ? CLIENT_COLUMNS[id] : OPERATOR_COLUMNS[id];
}

export function columnHint(id: ColumnId): string {
  return COLUMN_HINTS[id];
}

export function kindLabel(kind: CardKind): string {
  if (kind === "bug") return "Bug";
  if (kind === "feature") return "Feature";
  return "Chore";
}

export function priorityLabel(priority: Priority): string {
  if (priority === "low") return "Low";
  if (priority === "medium") return "Medium";
  if (priority === "high") return "High";
  return "None";
}

export function cardMeta(card: Card): string {
  const parts = [kindLabel(card.kind)];
  if (card.priority !== "none") parts.push(priorityLabel(card.priority));
  parts.push(card.issue ? `#${card.issue.number}` : "Draft");
  return parts.join(" · ");
}

export function phaseLabel(status: RunStatus | null | undefined): string | null {
  if (status === "queued" || status === "planning") return "Planning";
  if (status === "building" || status === "verifying") return "Building";
  if (status === "reviewing") return "Reviewing";
  return null;
}

export function isActiveRun(status: RunStatus | null | undefined): boolean {
  return status != null && isActiveRunStatus(status);
}

export function showFail(card: Card): boolean {
  return card.latestRunStatus === "failed";
}

export function showBlocked(card: Card): boolean {
  return card.latestRunStatus === "blocked";
}

export function verdictLabel(verdict: "PASS" | "FAIL" | null, clientView: boolean): string {
  if (verdict === "PASS") return clientView ? "Checked" : "PASS";
  if (verdict === "FAIL") return clientView ? "Needs another pass" : "FAIL";
  return "Pending";
}

export function policyLabel(policy: LabelPolicy): string {
  if (policy === "read-only") return "Read only";
  if (policy === "sync-existing") return "Sync existing";
  return "Manage";
}

export function boardAdapterLabel(adapter: BoardAdapterKind): string {
  switch (adapter) {
    case "github-issues":
      return "GitHub Issues";
    case "trello":
      return "Trello";
    case "asana":
      return "Asana";
    case "builtin":
      return "Built-in";
  }
}

export function roleLabel(role: RouteRole): string {
  if (role === "planner") return "Planner";
  if (role === "builder") return "Builder";
  return "Critic";
}

export function fallbackProviderLabel(id: ProviderId): string {
  switch (id) {
    case "claude":
      return "Claude";
    case "codex":
      return "Codex";
    case "tfcode":
      return "TFCode";
    case "cursor":
      return "Cursor";
    case "antigravity":
      return "Antigravity";
    case "anthropic":
      return "Anthropic";
    case "openai":
      return "OpenAI";
    case "toothfairy":
      return "ToothFairyAI";
    case "openrouter":
      return "OpenRouter";
    case "demo":
      return "Demo";
  }
}

export function runStatusLabel(status: RunStatus): string {
  switch (status) {
    case "queued":
      return "Queued";
    case "planning":
      return "Planning";
    case "planned":
      return "Plan ready";
    case "building":
      return "Building";
    case "verifying":
      return "Checking";
    case "reviewing":
      return "Reviewing";
    case "pr_ready":
      return "Ready for a pull request";
    case "failed":
      return "Failed";
    case "blocked":
      return "Blocked";
  }
}

export function planPill(card: Card): "Plan pending" | "Plan approved" | null {
  if (card.planApproval === "pending") return "Plan pending";
  if (card.planApproval === "approved") return "Plan approved";
  return null;
}

export function sameUnderlyingVendor(route: RouteConfig): boolean {
  const builder = canonicalVendor(route.builder.provider);
  const reviewer = canonicalVendor(route.reviewer.provider);
  if (builder === "demo" && reviewer === "demo") return false;
  return builder === reviewer;
}

export function formatWhen(iso: string | null | undefined): string {
  if (!iso) return "Not synced yet";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "Not synced yet";
  return new Intl.DateTimeFormat(undefined, {
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit"
  }).format(date);
}

export function syncedLabel(iso: string | null | undefined): string {
  if (!iso) return "Not synced yet";
  const formatted = formatWhen(iso);
  if (formatted === "Not synced yet") return formatted;
  return `Synced ${formatted}`;
}

export function transportSentence(transport: "resend" | "local" | "off"): string {
  if (transport === "resend") return "Will send with Resend";
  if (transport === "local") return "Will stay on this Mac";
  return "Email is not configured";
}

export function authModeLabel(mode: "subscription" | "api_key" | "demo"): string {
  if (mode === "subscription") return "Subscription";
  if (mode === "api_key") return "API key";
  return "Demo";
}

function formatAgeSeconds(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  if (safe < 60) return `${safe}s ago`;
  const minutes = Math.floor(safe / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ago`;
}

/** Plain-English summary of a remote run's worker assignment, lease state, and heartbeat age. */
export function remoteRunSummary(run: Pick<Run, "remote" | "worker">): string | null {
  if (!run.remote || !run.worker) return null;
  const { workerName, leaseState, lastHeartbeatAgeSeconds, waitReason } = run.worker;
  const name = workerName ?? "Unassigned";
  const heartbeat = lastHeartbeatAgeSeconds === null
    ? "no heartbeat yet"
    : `last heartbeat ${formatAgeSeconds(lastHeartbeatAgeSeconds)}`;
  switch (leaseState) {
    case "unclaimed":
      if (waitReason === "no_worker") return "Remote worker: waiting (no eligible worker online)";
      if (waitReason === "workers_busy") return "Remote worker: waiting (eligible workers busy)";
      return "Remote worker: waiting for a worker";
    case "leased":
      return `Remote worker: ${name} · leased · ${heartbeat}`;
    case "cancelling":
      return `Remote worker: ${name} · cancelling · ${heartbeat}`;
    case "expired":
      return `Remote worker: ${name} · lease expired · ${heartbeat}`;
    case "lost":
      return `Remote worker: ${name} · worker lost`;
    case "finished":
      return workerName ? `Remote worker: ${workerName}` : "Remote run";
  }
}

export function workerStatusLabel(status: WorkerStatus): string {
  switch (status) {
    case "online":
      return "Online";
    case "stale":
      return "Stale";
    case "revoked":
      return "Revoked";
  }
}

export function workerDetailSummary(
  worker: Pick<WorkerSummary, "status" | "capacity" | "lastHeartbeatAgeSeconds" | "activeRuns">
): string {
  const heartbeat = worker.lastHeartbeatAgeSeconds === null
    ? "no heartbeat yet"
    : `last heartbeat ${formatAgeSeconds(worker.lastHeartbeatAgeSeconds)}`;
  if (worker.status === "revoked") {
    return worker.lastHeartbeatAgeSeconds === null
      ? "No heartbeat recorded"
      : `Last heartbeat ${formatAgeSeconds(worker.lastHeartbeatAgeSeconds)}`;
  }
  const load = `${worker.capacity.activeRuns}/${worker.capacity.maxConcurrentRuns} active`;
  if (worker.activeRuns.length > 0) {
    const runs = worker.activeRuns.map((run) => `${run.productSlug} (${run.status})`).join(", ");
    return `${load} · ${runs} · ${heartbeat}`;
  }
  return `${load} · ${heartbeat}`;
}
