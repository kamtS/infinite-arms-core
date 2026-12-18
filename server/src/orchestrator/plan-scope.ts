import {
  parsePlanSize, planSizeBlocked, planTooLargeMessage,
  type FactoryManifest, type Card
} from "@infinite-arms/shared";

export function planBlocksWork(planMarkdown: string, rules: FactoryManifest["rules"]): boolean {
  return planSizeBlocked(parsePlanSize(planMarkdown), rules.maxPlanSize);
}

export function planScopeBlockReason(rules: FactoryManifest["rules"]): string {
  return planTooLargeMessage(rules.maxPlanSize);
}

/** Fail when the pending plan is too large for approval or a build. */
export function assertPlanScopeAllowsWork(planMarkdown: string | null | undefined, rules: FactoryManifest["rules"]): void {
  if (!planMarkdown?.trim()) return;
  if (planBlocksWork(planMarkdown, rules)) {
    throw new PlanScopeError(planScopeBlockReason(rules));
  }
}

export class PlanScopeError extends Error {
  readonly code = "plan_too_large" as const;
  constructor(message: string) {
    super(message);
    this.name = "PlanScopeError";
  }
}

export type PendingPlanLoader = (card: Card) => string | null;