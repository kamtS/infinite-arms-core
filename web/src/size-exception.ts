import { sizeExceptionCovers } from "@infinite-arms/shared";
import type { Card } from "@infinite-arms/shared";

export type SizeExceptionView = "granted" | "available";

/**
 * What the size exception control shows for an oversized plan. An exception that covers a different plan
 * revision than the one on screen is not shown as granted: the server rejects it as stale.
 */
export function sizeExceptionView(card: Pick<Card, "planRunId" | "sizeException">, planSource: string): SizeExceptionView {
  return sizeExceptionCovers(card) && card.planRunId === planSource ? "granted" : "available";
}

/** The name is required and the server caps it at 120 characters. */
export function validGrantName(name: string): string | null {
  const trimmed = name.trim();
  return trimmed && trimmed.length <= 120 ? trimmed : null;
}
