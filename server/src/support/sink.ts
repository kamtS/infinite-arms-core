import { randomUUID } from "node:crypto";
import {
  formatGroupedReportNote,
  formatSupportIssueBody,
  supportTicketToCardKind,
  type Card,
  type CardSupportMeta,
  type FactoryManifest,
  type IssueLink,
  type LabelSyncState,
  type SubmitSupportTicketResponse,
  type SupportSinkKind,
  type SupportTicketSubmission
} from "@infinite-arms/shared";
import type { FactoryStore, GithubGateway } from "../contracts.js";
import { evaluateSupportTicket, shouldAutoPlanSupportCard } from "./triage.js";

export interface SupportSink {
  readonly kind: SupportSinkKind;
  createTicket(
    manifest: FactoryManifest,
    card: Card
  ): Promise<{ issue: IssueLink | null; labelSync: LabelSyncState }>;
  appendGroupedReport(
    manifest: FactoryManifest,
    card: Card,
    ticket: SupportTicketSubmission,
    reportCount: number
  ): Promise<void>;
}

export function createBuiltinSupportSink(): SupportSink {
  return {
    kind: "builtin",
    async createTicket() {
      return { issue: null, labelSync: "not-applicable" };
    },
    async appendGroupedReport() {
      // Built-in mode stores grouped reports directly on the card in SQLite.
    }
  };
}

export function createGithubSupportSink(github: GithubGateway): SupportSink {
  return {
    kind: "github-issues",
    async createTicket(manifest, card) {
      return github.publishCard(manifest, card);
    },
    async appendGroupedReport(manifest, card, ticket, reportCount) {
      if (!card.issue || !github.commentOnIssue) return;
      const comment = formatGroupedReportNote(ticket, reportCount);
      await github.commentOnIssue(manifest, card.issue.number, comment);
    }
  };
}

export function createSupportSink(
  manifest: FactoryManifest,
  deps: { github: GithubGateway }
): SupportSink {
  switch (manifest.support.sink) {
    case "builtin":
      return createBuiltinSupportSink();
    case "github-issues":
      return createGithubSupportSink(deps.github);
  }
}

export async function ingestSupportTicket(
  manifest: FactoryManifest,
  ticket: SupportTicketSubmission,
  deps: { store: FactoryStore; github: GithubGateway; sink?: SupportSink; nowIso?: string }
): Promise<SubmitSupportTicketResponse> {
  const { store, github } = deps;
  const sink = deps.sink ?? createSupportSink(manifest, { github });
  const nowIso = deps.nowIso ?? new Date().toISOString();
  const slug = manifest.product.slug;
  const openCards = store.listCards(slug).filter((c) => c.column === "intake");
  const evaluation = evaluateSupportTicket(ticket, openCards, manifest.support.triage, nowIso);

  const recentHourIso = new Date(Date.parse(nowIso) - 3_600_000).toISOString();
  const recentAutoPlans = store.countRecentRuns?.(slug, "plan", recentHourIso) ?? 0;

  if (evaluation.matchedCard) {
    const existing = evaluation.matchedCard;
    const note = formatGroupedReportNote(ticket, evaluation.meta.reportCount);
    const updatedBody = `${existing.body.trimEnd()}\n\n${note}`;
    const updated = store.transaction(() => {
      const card = store.updateCard(existing.id, {
        body: updatedBody,
        priority: evaluation.priority,
        support: evaluation.meta
      });
      if (!card) throw new Error("Matched support card no longer exists.");
      store.recordActivity({
        productSlug: slug,
        cardId: card.id,
        cardTitle: card.title,
        kind: "support_grouped",
        summary: `Grouped support report #${evaluation.meta.reportCount} (${evaluation.meta.triageReason}).`
      });
      return card;
    });

    try {
      await sink.appendGroupedReport(manifest, updated, ticket, evaluation.meta.reportCount);
    } catch {
      // Local grouping succeeded; sink comment failure should not lose the report.
    }

    return {
      card: updated,
      grouped: true,
      triage: updated.support as CardSupportMeta,
      autoPlanEligible: shouldAutoPlanSupportCard(manifest, updated, recentAutoPlans)
    };
  }

  const formattedBody = formatSupportIssueBody(ticket, evaluation.meta);
  const created = store.transaction(() => {
    const card = store.createCard({
      id: randomUUID(),
      productSlug: slug,
      boardId: "global",
      column: "intake",
      priority: evaluation.priority,
      kind: supportTicketToCardKind(ticket.kind),
      title: ticket.title.trim(),
      body: formattedBody,
      paths: [],
      issue: null,
      route: manifest.route,
      labelSync: "not-applicable",
      support: evaluation.meta
    });
    store.recordActivity({
      productSlug: slug,
      cardId: card.id,
      cardTitle: card.title,
      kind: "support_ticket",
      summary: `Support ticket captured (${evaluation.meta.triageReason}).`
    });
    return card;
  });

  // Never push obvious spam outward to an external tracker.
  let finalCard = created;
  if (evaluation.meta.triageStatus !== "spam") {
    try {
      const published = await sink.createTicket(manifest, created);
      if (published.issue) {
        finalCard = store.updateCard(created.id, {
          issue: published.issue,
          labelSync: published.labelSync
        }) ?? created;
      }
    } catch {
      // Keep the locally captured card intact if the remote sink is temporarily unreachable.
    }
  }

  return {
    card: finalCard,
    grouped: false,
    triage: (finalCard.support ?? evaluation.meta) as CardSupportMeta,
    autoPlanEligible: shouldAutoPlanSupportCard(manifest, finalCard, recentAutoPlans)
  };
}
