export type PlanSize = "S" | "M" | "L";
export type MaxPlanSize = "S" | "M";

const SIZE_RANK: Record<PlanSize, number> = { S: 0, M: 1, L: 2 };

/** Read `Size: S|M|L` from the Plain-English Summary (or full plan as fallback). */
export function parsePlanSize(markdown: string): PlanSize | null {
  const summary = extractPlainEnglishSummary(markdown);
  const text = summary ?? markdown;
  const match = text.match(/^Size:\s*(S|M|L)\s*$/im);
  return match ? (match[1] as PlanSize) : null;
}

export function extractPlainEnglishSummary(markdown: string): string | null {
  const lines = markdown.split(/\r?\n/);
  const start = lines.findIndex((line) => /^##\s+Plain-English Summary\s*$/i.test(line));
  if (start === -1) return null;
  const section = lines.slice(start + 1);
  const boundary = (line: string) => /^\s*(?:#{1,6}\s|---)/.test(line);
  const end = section.findIndex(boundary);
  return section.slice(0, end === -1 ? undefined : end).join("\n").trim() || null;
}

/** Default cap is M: only L is blocked unless `maxPlanSize` tightens it. */
export function planSizeBlocked(size: PlanSize | null, maxPlanSize?: MaxPlanSize): boolean {
  if (!size) return false;
  const maxRank = maxPlanSize ? SIZE_RANK[maxPlanSize] : SIZE_RANK.M;
  return SIZE_RANK[size] > maxRank;
}

export function planTooLargeMessage(maxPlanSize?: MaxPlanSize): string {
  const cap = maxPlanSize ?? "M";
  if (cap === "S") {
    return "This Plan Card is Size M or L. Split the work into Size S cards (see the suggested split) before approving.";
  }
  return "This Plan Card is Size L. Split the work into smaller Size S or M cards (see the suggested split) before approving.";
}

export interface SuggestedChildCard {
  title: string;
  size: "S" | "M";
  paths: string[];
  check: string;
}

/**
 * Read the "Suggested split" section. One child per bullet:
 * `- <title> | Size: S|M | Paths: a/**, b/** | Check: <acceptance check>`
 */
export function parseSuggestedSplit(markdown: string): SuggestedChildCard[] {
  const lines = markdown.split(/\r?\n/);
  const start = lines.findIndex((line) => /^##\s+Suggested split\b/i.test(line));
  if (start === -1) return [];
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^\s*(?:#{1,6}\s|---)/.test(line));
  const children: SuggestedChildCard[] = [];
  for (const line of end === -1 ? rest : rest.slice(0, end)) {
    const bullet = line.match(/^\s*(?:[-*]|\d+\.)\s+(.+)$/);
    if (!bullet) continue;
    const [title = "", ...fields] = (bullet[1] ?? "").split("|").map((part) => part.trim());
    const field = (name: string) =>
      fields.find((f) => f.toLowerCase().startsWith(`${name}:`))?.slice(name.length + 1).trim() ?? "";
    const size = field("size").toUpperCase();
    if (!title || (size !== "S" && size !== "M")) continue;
    const paths = field("paths").split(",").map((p) => p.trim().replace(/^`|`$/g, "")).filter(Boolean);
    children.push({ title, size, paths, check: field("check") });
  }
  return children;
}
