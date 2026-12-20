import type { Card, FactoryManifest } from "@infinite-arms/shared";
import type { BoardApprovalResult, FactoryStore } from "../contracts.js";
import type { PendingPlanLoader } from "../orchestrator/plan-scope.js";
import { planBlocksWork, planScopeBlockReason } from "../orchestrator/plan-scope.js";

export const normalize = (value: string) => value.trim().toLowerCase();
export const planMarker = (id?: string | null) => `<!-- infinite-arms:plan${id ? `=${id}` : ""} -->`;
export const resultMarker = (id: string) => `<!-- infinite-arms:result=${id} -->`;

const rejected = (reason: string): BoardApprovalResult => ({ approved: false, approver: null, reason });

export type BoardAction =
  | { kind: "edit" }
  | { kind: "comment"; identities: (string | undefined)[]; text: string }
  | { kind: "move"; identities: (string | undefined)[]; destination?: string };

interface History {
  source: "Trello" | "Asana";
  /** Newest first, including edits and moves by *all* users. */
  actions(): Promise<BoardAction[]>;
  readyId(): Promise<string | undefined>;
}

/** Approval is valid only within the current plan or retry window. */
export async function checkExternalApproval(
  store: FactoryStore, manifest: FactoryManifest, card: Card, history: History, pendingPlan?: PendingPlanLoader
): Promise<BoardApprovalResult> {
  const approvers = new Set(manifest.board.approvers.map(normalize).filter(Boolean));
  if (!approvers.size) return rejected("No board.approvers configured; refusing unattended approval.");
  if (manifest.rules.requirePlanApproval && (!card.planRunId || card.planApproval === "none")) {
    return rejected("Generate a Plan Card before approving this card.");
  }
  if (manifest.rules.requirePlanApproval && pendingPlan) {
    const plan = pendingPlan(card);
    if (plan && planBlocksWork(plan, manifest.rules, card)) return rejected(planScopeBlockReason(manifest.rules));
  }

  const latest = store.listRunsForCard(card.id, 1)[0];
  const retry = latest?.mode === "build" && (latest.status === "blocked" || latest.status === "failed");
  const expected = retry ? resultMarker(latest.id) : card.planRunId ? planMarker(card.planRunId) : null;
  let found = false;
  let candidate: { approver: string; reason: string } | undefined;
  let moved = false;
  for (const action of await history.actions()) {
    if (action.kind === "edit") break;
    if (action.kind === "comment" && /^<!-- infinite-arms:(plan|result)[= ]/.test(action.text)) {
      found = !!expected && action.text.startsWith(expected);
      break;
    }
    // A subsequent move supersedes earlier Ready transitions and comments, even
    // if the new actor is not on the allowlist.
    if (candidate || moved) continue;
    moved = action.kind === "move";
    const approver = action.identities.find((id) => typeof id === "string" && approvers.has(normalize(id)));
    if (!approver) continue;
    if (action.kind === "comment" && /^\s*\/?approve(?:\s|$)/i.test(action.text)) {
      candidate = { approver, reason: `${approver} approved in ${history.source}.` };
    } else if (action.kind === "move" && action.destination && action.destination === await history.readyId()) {
      candidate = { approver, reason: `Moved to Ready by ${approver} on ${history.source}.` };
    }
  }
  if (expected && !found) return rejected("The current plan or retry notice is missing from the board history.");
  return candidate ? { approved: true, ...candidate } : rejected("No approval from a configured board approver.");
}
