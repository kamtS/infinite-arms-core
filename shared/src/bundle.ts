import type { MaxPlanSize, PlanSize } from "./plan-card.js";

/** A size S card is 1 point, M is 2. A bundle may not exceed the cap (S = 1, M = 2). */
const SIZE_POINTS: Record<PlanSize, number> = { S: 1, M: 2, L: 3 };

export interface BundleCandidate {
  id: string;
  title: string;
  /** Path globs the card declares or its plan lists. */
  paths: string[];
  /** Size read from the card's plan. Cards without a plan size are never suggested. */
  size: PlanSize | null;
}

export interface BundleSuggestion {
  id: string;
  title: string;
  size: PlanSize;
  /** Plan paths that overlap this card's paths. */
  sharedPaths: string[];
  overlap: number;
}

export interface BundleOptions {
  maxPlanSize?: MaxPlanSize;
  /** Cards already accepted into the bundle. They count toward the size cap. */
  accepted?: Pick<BundleCandidate, "size">[];
  limit?: number;
}

const PATH_TOKEN = /`([^`\s]+)`/g;

/** Collect path-like tokens (contain `/`, or end in a file extension) from backticked text in a plan. */
export function extractPlanPaths(markdown: string): string[] {
  const found = new Set<string>();
  for (const match of markdown.matchAll(PATH_TOKEN)) {
    const token = (match[1] ?? "").replace(/^\.\//, "").replace(/[,.:;]+$/, "");
    if (/^[\w@.*/{}\[\]-]+$/.test(token) && (token.includes("/") || /\.\w{1,5}$/.test(token))) found.add(token);
  }
  return [...found];
}

/** Directory prefix of a glob up to its first wildcard segment, e.g. `web/src/**` → `web/src`. */
function globBase(glob: string): string {
  const parts = glob.replace(/^\.\//, "").split("/").filter(Boolean);
  const keep: string[] = [];
  for (const part of parts) {
    if (/[*?{[]/.test(part)) break;
    keep.push(part);
  }
  return keep.join("/");
}

/** Two paths or globs overlap when one's literal base is the other's base or sits beneath it. */
export function pathsOverlap(a: string, b: string): boolean {
  const left = globBase(a);
  const right = globBase(b);
  if (!left || !right) return false;
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

export function bundleFits(sizes: (PlanSize | null)[], maxPlanSize: MaxPlanSize = "M"): boolean {
  let total = 0;
  for (const size of sizes) {
    if (!size) return false;
    total += SIZE_POINTS[size];
  }
  return total <= SIZE_POINTS[maxPlanSize];
}

/**
 * Rank other open cards that touch the same code as the current plan.
 * Highest overlap first, then smallest size, then id. Suggestions only: a person accepts each one.
 */
export function suggestBundles(
  planPaths: string[],
  planSize: PlanSize | null,
  candidates: BundleCandidate[],
  options: BundleOptions = {}
): BundleSuggestion[] {
  const base = [planSize, ...(options.accepted ?? []).map((card) => card.size)];
  const out: BundleSuggestion[] = [];
  for (const card of candidates) {
    if (!card.size || !bundleFits([...base, card.size], options.maxPlanSize)) continue;
    const shared = planPaths.filter((p) => card.paths.some((c) => pathsOverlap(p, c)));
    if (shared.length === 0) continue;
    out.push({ id: card.id, title: card.title, size: card.size, sharedPaths: shared, overlap: shared.length });
  }
  out.sort((x, y) => y.overlap - x.overlap || SIZE_POINTS[x.size] - SIZE_POINTS[y.size] || x.id.localeCompare(y.id));
  return out.slice(0, options.limit ?? 5);
}
