import type { CardKind } from "./domain.js";

export type SupportSinkKind = "github-issues" | "builtin";
export type SupportTriageMode = "off" | "group-and-score" | "auto-plan-quick-wins" | "auto-plan-all";
export type SupportImpact = "low" | "medium" | "high";
export type SupportEffort = "trivial" | "small" | "medium" | "large";
export type SupportTicketKind = "bug" | "feature" | "question";
export type SupportTriggerMode = "dropdown" | "floating";
export type SupportWidgetPosition = "bottom-right" | "bottom-left" | "top-right";
export type SupportBrandingMode = "subtle" | "off";
export type SupportWidgetTheme = "auto" | "light" | "dark" | "host";
export type SupportTriageStatus = "untriaged" | "triaged" | "grouped" | "spam" | "needs_info";

export const SUPPORT_SINK_KINDS: readonly SupportSinkKind[] = ["github-issues", "builtin"] as const;
export const SUPPORT_TRIAGE_MODES: readonly SupportTriageMode[] = [
  "off",
  "group-and-score",
  "auto-plan-quick-wins",
  "auto-plan-all"
] as const;
export const SUPPORT_IMPACTS: readonly SupportImpact[] = ["low", "medium", "high"] as const;
export const SUPPORT_EFFORTS: readonly SupportEffort[] = ["trivial", "small", "medium", "large"] as const;
export const SUPPORT_TICKET_KINDS: readonly SupportTicketKind[] = ["bug", "feature", "question"] as const;
export const SUPPORT_TRIGGER_MODES: readonly SupportTriggerMode[] = ["dropdown", "floating"] as const;
export const SUPPORT_WIDGET_POSITIONS: readonly SupportWidgetPosition[] = [
  "bottom-right",
  "bottom-left",
  "top-right"
] as const;
export const SUPPORT_BRANDING_MODES: readonly SupportBrandingMode[] = ["subtle", "off"] as const;
export const SUPPORT_WIDGET_THEMES: readonly SupportWidgetTheme[] = ["auto", "light", "dark", "host"] as const;

export interface SupportTriageConfig {
  mode: SupportTriageMode;
  minImpactForAutoPlan: SupportImpact;
  maxEffortForAutoPlan: SupportEffort;
  minReportsForAutoPlan: number;
  maxAutoPlansPerHour: number;
  similarityThreshold: number;
}

export interface SupportWidgetConfig {
  trigger: SupportTriggerMode;
  position: SupportWidgetPosition;
  branding: SupportBrandingMode;
  theme: SupportWidgetTheme;
  inheritFonts: boolean;
  label: string;
  accentColor: string | null;
}

export interface SupportConfig {
  enabled: boolean;
  sink: SupportSinkKind;
  sourceLabel: string;
  requireIdentity: boolean;
  triage: SupportTriageConfig;
  widget: SupportWidgetConfig;
}

export interface SupportDeviceContext {
  route?: string | null;
  viewport?: string | null;
  pointer?: "coarse" | "fine" | "unknown";
  platform?: string | null;
  appVersion?: string | null;
}

export interface SupportReporter {
  id?: string | null;
  name?: string | null;
  org?: string | null;
}

export interface SupportTicketSubmission {
  kind: SupportTicketKind;
  title: string;
  currentState: string;
  expectedOutcome?: string;
  steps?: string;
  context?: SupportDeviceContext;
  reporter?: SupportReporter;
  clientRequestId?: string;
  honeypot?: string;
}

export interface CardSupportMeta {
  source: "widget" | "api";
  reportCount: number;
  impact: SupportImpact;
  effort: SupportEffort;
  quickWin: boolean;
  triageStatus: SupportTriageStatus;
  triageReason: string;
  lastReportedAt: string;
  routes: string[];
}

export function defaultSupportConfig(): SupportConfig {
  return {
    enabled: true,
    sink: "github-issues",
    sourceLabel: "ia:source:support",
    requireIdentity: false,
    triage: {
      mode: "group-and-score",
      minImpactForAutoPlan: "medium",
      maxEffortForAutoPlan: "small",
      minReportsForAutoPlan: 1,
      maxAutoPlansPerHour: 3,
      similarityThreshold: 0.45
    },
    widget: {
      trigger: "floating",
      position: "bottom-right",
      branding: "subtle",
      theme: "auto",
      inheritFonts: false,
      label: "Support",
      accentColor: null
    }
  };
}

export function impactRank(impact: SupportImpact): number {
  if (impact === "high") return 3;
  if (impact === "medium") return 2;
  return 1;
}

export function effortRank(effort: SupportEffort): number {
  if (effort === "trivial") return 1;
  if (effort === "small") return 2;
  if (effort === "medium") return 3;
  return 4;
}

export function supportTicketToCardKind(kind: SupportTicketKind): CardKind {
  if (kind === "bug") return "bug";
  if (kind === "feature") return "feature";
  return "chore";
}

/**
 * Strip origins, query strings, and fragments so auth/reset tokens in URLs
 * never leak into GitHub Issues or stored cards.
 */
export function sanitizeSupportRoute(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let pathname = trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      pathname = new URL(trimmed).pathname;
    } catch {
      return null;
    }
  } else {
    pathname = trimmed.split(/[?#]/, 1)[0] ?? "";
  }
  if (!pathname.startsWith("/") || pathname.startsWith("//")) return null;
  const normalized = pathname.replace(/\/{2,}/g, "/").slice(0, 200);
  if (!/^\/[A-Za-z0-9/_.:-]*$/.test(normalized)) return null;
  return normalized;
}

function cleanLine(value: string | null | undefined, max = 160): string | null {
  if (!value || typeof value !== "string") return null;
  const cleaned = value.replace(/[\r\n\t]+/g, " ").trim().slice(0, max);
  return cleaned.length > 0 ? cleaned : null;
}

export function formatSupportIssueBody(
  ticket: SupportTicketSubmission,
  triage?: Pick<CardSupportMeta, "impact" | "effort" | "quickWin" | "triageStatus" | "triageReason" | "reportCount">
): string {
  const sections: string[] = [];
  const tldr = ticket.title.trim();
  if (tldr) sections.push(`**TL;DR**\n${tldr}`);

  const current = ticket.currentState.trim();
  if (current) sections.push(`**Current state**\n${current}`);

  const expected = ticket.expectedOutcome?.trim();
  if (expected) sections.push(`**Expected outcome**\n${expected}`);

  const steps = ticket.steps?.trim();
  if (steps) sections.push(`**Steps**\n${steps}`);

  const contextLines: string[] = [];
  const route = sanitizeSupportRoute(ticket.context?.route);
  if (route) contextLines.push(`- Route: \`${route}\``);
  const viewport = cleanLine(ticket.context?.viewport, 60);
  if (viewport) contextLines.push(`- Viewport: ${viewport}`);
  if (ticket.context?.pointer && ticket.context.pointer !== "unknown") {
    contextLines.push(`- Input: ${ticket.context.pointer === "coarse" ? "touch" : "mouse"}`);
  }
  const platform = cleanLine(ticket.context?.platform, 80);
  if (platform) contextLines.push(`- Platform: ${platform}`);
  const appVersion = cleanLine(ticket.context?.appVersion, 48);
  if (appVersion) contextLines.push(`- App version: ${appVersion}`);

  const reporterParts = [
    cleanLine(ticket.reporter?.name, 80),
    cleanLine(ticket.reporter?.org, 80),
    cleanLine(ticket.reporter?.id, 80)
  ].filter(Boolean);
  if (reporterParts.length > 0) {
    contextLines.push(`- Reporter: ${reporterParts.join(" · ")}`);
  }

  if (contextLines.length > 0) {
    sections.push(
      `<details>\n<summary>Device &amp; context</summary>\n\n${contextLines.join("\n")}\n</details>`
    );
  }

  const footer: string[] = [
    "source: support-widget",
    `type: ${ticket.kind}`
  ];
  if (triage) {
    footer.push(`impact: ${triage.impact}`);
    footer.push(`effort: ${triage.effort}`);
    footer.push(`reports: ${triage.reportCount}`);
    if (triage.quickWin) footer.push("quick_win: true");
  }
  sections.push(`---\n${footer.join("\n")}`);

  return sections.join("\n\n");
}

export function formatGroupedReportNote(ticket: SupportTicketSubmission, reportCount: number): string {
  const route = sanitizeSupportRoute(ticket.context?.route);
  const viewport = cleanLine(ticket.context?.viewport, 60);
  const reporter = [
    cleanLine(ticket.reporter?.name, 80),
    cleanLine(ticket.reporter?.org, 80),
    cleanLine(ticket.reporter?.id, 80)
  ].filter(Boolean).join(" · ");

  const lines = [
    `### Additional support report (#${reportCount})`,
    "",
    `**Summary:** ${ticket.title.trim()}`,
    ticket.currentState.trim()
  ];
  if (ticket.expectedOutcome?.trim()) {
    lines.push("", `**Expected:** ${ticket.expectedOutcome.trim()}`);
  }
  const meta: string[] = [];
  if (route) meta.push(`Route: \`${route}\``);
  if (viewport) meta.push(`Viewport: ${viewport}`);
  if (reporter) meta.push(`Reporter: ${reporter}`);
  if (meta.length > 0) lines.push("", meta.join(" · "));
  return lines.join("\n");
}
