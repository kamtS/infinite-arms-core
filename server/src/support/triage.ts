import {
  effortRank,
  impactRank,
  sanitizeSupportRoute,
  type Card,
  type CardSupportMeta,
  type FactoryManifest,
  type Priority,
  type SupportEffort,
  type SupportImpact,
  type SupportTicketSubmission,
  type SupportTriageConfig
} from "@infinite-arms/shared";

const STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "but", "by", "can", "do", "does", "for", "from",
  "get", "has", "have", "i", "if", "in", "into", "is", "it", "its", "me", "my", "no", "not",
  "of", "on", "or", "our", "out", "so", "that", "the", "their", "them", "then", "there", "they",
  "this", "to", "up", "us", "was", "we", "when", "with", "you", "your"
]);

const HIGH_IMPACT_RE =
  /\b(crash(?:es|ed|ing)?|blank screen|white screen|500|502|503|cannot (?:sign in|log ?in|submit|save|pay|checkout|export)|can't (?:sign in|log ?in|submit|save|pay|checkout|export)|blocked|data loss|payment|checkout|billing|stuck|unusable|broken|fails? to load|login fails?)\b/i;
const MEDIUM_IMPACT_RE =
  /\b(error|bug|fails?|wrong|incorrect|missing|doesn't work|does not work|broken|overlap(?:s|ping)?|clipped|cut off|mobile|slow|confusing|timeout)\b/i;

const TRIVIAL_EFFORT_RE =
  /\b(typo|spelling|copy|wording|label|tooltip|placeholder|contrast|alignment|padding|margin|icon|link|broken link|404|font|button text|color|colour|z-index|overlap|clipped)\b/i;
const SMALL_EFFORT_RE =
  /\b(button|dropdown|modal|form|validation|error message|toast|banner|filter|sort|badge|empty state|focus|escape key|mobile|viewport|scroll|spacing|css|style|layout|redirect|date format|timezone)\b/i;
const LARGE_EFFORT_RE =
  /\b(migration|migrate|database|schema|sso|saml|oauth|multi-tenant|billing engine|rewrite|architecture|real-?time|websocket|offline sync|native app|import pipeline|permissions? model|audit log)\b/i;

const SPAM_URL_RE = /https?:\/\/\S+/gi;
const REPEATED_CHAR_RE = /(.)\1{9,}/;

export function tokenizeSupportText(input: string): Set<string> {
  const tokens = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(" ")
    .map((t) => t.trim())
    .filter((t) => t.length >= 3 && !STOP_WORDS.has(t));
  return new Set(tokens);
}

export function stripSupportBoilerplate(body: string): string {
  return body
    .replace(/<details>[\s\S]*?<\/details>/gi, " ")
    .replace(/\n---\n[\s\S]*$/m, " ")
    .replace(/### Additional support report \(#\d+\)/gi, " ")
    .replace(/\*\*(?:TL;DR|Current state|Expected outcome|Steps|Summary|Expected):?\*\*/gi, " ")
    .trim();
}

export function ticketSimilarity(
  incomingText: string,
  incomingRoute: string | null,
  candidate: Card
): number {
  const a = tokenizeSupportText(incomingText);
  const b = tokenizeSupportText(`${candidate.title} ${stripSupportBoilerplate(candidate.body).slice(0, 600)}`);
  if (a.size === 0 || b.size === 0) return 0;
  let overlap = 0;
  for (const token of a) {
    if (b.has(token)) overlap += 1;
  }
  const union = a.size + b.size - overlap;
  const jaccard = union === 0 ? 0 : overlap / union;
  const sameRoute =
    Boolean(incomingRoute) &&
    Boolean(candidate.support?.routes?.includes(incomingRoute!));
  return Math.min(1, jaccard + (sameRoute ? 0.15 : 0));
}

export interface DuplicateMatch {
  card: Card;
  score: number;
}

export function findDuplicateSupportCard(
  ticket: SupportTicketSubmission,
  openIntakeCards: readonly Card[],
  threshold: number
): DuplicateMatch | null {
  const incomingRoute = sanitizeSupportRoute(ticket.context?.route);
  const incomingText = `${ticket.title} ${ticket.currentState} ${ticket.expectedOutcome ?? ""}`;
  let best: DuplicateMatch | null = null;

  for (const candidate of openIntakeCards) {
    if (candidate.column !== "intake") continue;
    if (candidate.issue?.state === "closed") continue;
    if (candidate.support?.triageStatus === "spam") continue;
    const score = ticketSimilarity(incomingText, incomingRoute, candidate);
    if (score >= threshold && (!best || score > best.score)) {
      best = { card: candidate, score };
    }
  }
  return best;
}

export function detectLowSignal(ticket: SupportTicketSubmission): { status: "spam" | "needs_info"; reason: string } | null {
  if (ticket.honeypot && ticket.honeypot.trim().length > 0) {
    return { status: "spam", reason: "Triggered invisible spam guard." };
  }
  const combined = `${ticket.title} ${ticket.currentState}`.trim();
  const urls = combined.match(SPAM_URL_RE) ?? [];
  if (urls.length >= 4) {
    return { status: "spam", reason: "Excessive external links." };
  }
  if (REPEATED_CHAR_RE.test(combined)) {
    return { status: "spam", reason: "Repeated character spam pattern." };
  }
  const alphaWords = combined.replace(/[^A-Za-z0-9\s]/g, " ").trim().split(/\s+/).filter(Boolean);
  if (combined.length < 14 || alphaWords.length < 3) {
    return { status: "needs_info", reason: "Too brief to act on — needs reproduction detail." };
  }
  return null;
}

export function scoreImpact(
  text: string,
  kind: SupportTicketSubmission["kind"],
  reportCount: number
): SupportImpact {
  let base: SupportImpact = "low";
  if (HIGH_IMPACT_RE.test(text)) {
    base = "high";
  } else if (kind === "bug" || MEDIUM_IMPACT_RE.test(text)) {
    base = "medium";
  }

  // Repeated independent user reports escalate impact automatically.
  if (reportCount >= 3 && base === "medium") return "high";
  if (reportCount >= 2 && base === "low") return "medium";
  return base;
}

export function scoreEffort(text: string, kind: SupportTicketSubmission["kind"]): SupportEffort {
  if (LARGE_EFFORT_RE.test(text)) return "large";
  if (TRIVIAL_EFFORT_RE.test(text)) return "trivial";
  if (SMALL_EFFORT_RE.test(text)) return "small";
  if (kind === "question") return "small";
  return "medium";
}

export function isQuickWin(
  impact: SupportImpact,
  effort: SupportEffort,
  reportCount: number,
  config: SupportTriageConfig
): boolean {
  return (
    impactRank(impact) >= impactRank(config.minImpactForAutoPlan) &&
    effortRank(effort) <= effortRank(config.maxEffortForAutoPlan) &&
    reportCount >= config.minReportsForAutoPlan
  );
}

export function priorityForSupport(impact: SupportImpact, quickWin: boolean, reportCount: number): Priority {
  if (impact === "high" || (quickWin && reportCount >= 2)) return "high";
  if (impact === "medium" || quickWin) return "medium";
  return "low";
}

export interface TriageEvaluation {
  meta: CardSupportMeta;
  priority: Priority;
  matchedCard: Card | null;
}

export function evaluateSupportTicket(
  ticket: SupportTicketSubmission,
  openIntakeCards: readonly Card[],
  config: SupportTriageConfig,
  nowIso = new Date().toISOString()
): TriageEvaluation {
  const route = sanitizeSupportRoute(ticket.context?.route);
  const text = `${ticket.title}\n${ticket.currentState}\n${ticket.expectedOutcome ?? ""}\n${ticket.steps ?? ""}`;

  if (config.mode === "off") {
    return {
      matchedCard: null,
      priority: "none",
      meta: {
        source: "widget",
        reportCount: 1,
        impact: "medium",
        effort: "medium",
        quickWin: false,
        triageStatus: "untriaged",
        triageReason: "Support triage is turned off for this product.",
        lastReportedAt: nowIso,
        routes: route ? [route] : []
      }
    };
  }

  const lowSignal = detectLowSignal(ticket);
  if (lowSignal) {
    return {
      matchedCard: null,
      priority: "none",
      meta: {
        source: "widget",
        reportCount: 1,
        impact: "low",
        effort: "medium",
        quickWin: false,
        triageStatus: lowSignal.status,
        triageReason: lowSignal.reason,
        lastReportedAt: nowIso,
        routes: route ? [route] : []
      }
    };
  }

  const duplicate = findDuplicateSupportCard(ticket, openIntakeCards, config.similarityThreshold);
  const existingReports = duplicate?.card.support?.reportCount ?? (duplicate ? 1 : 0);
  const reportCount = existingReports + 1;

  const existingRoutes = duplicate?.card.support?.routes ?? [];
  const routes = route && !existingRoutes.includes(route)
    ? [...existingRoutes, route].slice(-10)
    : existingRoutes.length > 0
      ? existingRoutes
      : route
        ? [route]
        : [];

  const scoringText = duplicate ? `${duplicate.card.title}\n${duplicate.card.body}\n${text}` : text;
  const impact = scoreImpact(scoringText, ticket.kind, reportCount);
  const effort = scoreEffort(scoringText, ticket.kind);
  const quickWin = isQuickWin(impact, effort, reportCount, config);
  const priority = priorityForSupport(impact, quickWin, reportCount);

  const reasonParts: string[] = [];
  if (duplicate) {
    reasonParts.push(`Grouped ${reportCount} similar reports`);
  }
  reasonParts.push(`${impact} impact · ${effort} fix`);
  if (quickWin) {
    reasonParts.push("quick win");
  }

  return {
    matchedCard: duplicate?.card ?? null,
    priority,
    meta: {
      source: "widget",
      reportCount,
      impact,
      effort,
      quickWin,
      triageStatus: duplicate ? "grouped" : "triaged",
      triageReason: reasonParts.join(" — "),
      lastReportedAt: nowIso,
      routes
    }
  };
}

export function isSupportTaggedCard(manifest: FactoryManifest, card: Card): boolean {
  if (card.support) return true;
  const label = manifest.support.sourceLabel.toLowerCase();
  if (card.issue?.labels.some((item) => item.toLowerCase() === label)) return true;
  return /^source:\s*support-widget\b/im.test(card.body);
}

/**
 * Triage a support card that arrived externally (for example via a host-app
 * GitHub Issues relay synced by the daemon).
 */
export function triageSyncedSupportCard(
  manifest: FactoryManifest,
  card: Card,
  nowIso = new Date().toISOString()
): { meta: CardSupportMeta; priority: Priority } {
  const routeMatch = card.body.match(/Route:\s*`([^`]+)`/i);
  const route = sanitizeSupportRoute(routeMatch?.[1]);
  const kind: SupportTicketSubmission["kind"] =
    card.kind === "bug" ? "bug" : card.kind === "feature" ? "feature" : "question";
  const evaluation = evaluateSupportTicket(
    {
      kind,
      title: card.title,
      currentState: card.body,
      context: route ? { route } : undefined
    },
    [],
    manifest.support.triage,
    nowIso
  );
  return { meta: evaluation.meta, priority: evaluation.priority };
}

export function shouldAutoPlanSupportCard(
  manifest: FactoryManifest,
  card: Card,
  recentAutoPlansInLastHour: number
): boolean {
  if (!manifest.support.enabled) return false;
  const triage = manifest.support.triage;
  if (triage.mode === "off" || triage.mode === "group-and-score") return false;
  if (card.column !== "intake" || card.planApproval !== "none") return false;
  if (recentAutoPlansInLastHour >= triage.maxAutoPlansPerHour) return false;

  const meta = card.support;
  if (!meta) return false;
  if (meta.triageStatus === "spam" || meta.triageStatus === "needs_info") return false;

  if (triage.mode === "auto-plan-all") return true;
  if (triage.mode === "auto-plan-quick-wins") {
    return isQuickWin(meta.impact, meta.effort, meta.reportCount, triage);
  }
  return false;
}
