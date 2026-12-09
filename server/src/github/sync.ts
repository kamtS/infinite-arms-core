import { randomUUID } from "node:crypto";
import { CARD_KINDS, COLUMN_IDS, type CardKind, type ColumnId, type FactoryManifest, type IssueLink, type Priority, type SyncResponse } from "@infinite-arms/shared";
import type { FactoryStore, GithubGateway, GithubIssueRemote } from "../contracts.js";

const markerPattern = /<!-- factory:card=([\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}) -->/i;
const headerPattern = /^<!-- factory:card=[\da-f-]+ -->\r?\nKind: (bug|feature|chore)\r?\nPriority: (none|low|medium|high)\r?\n\r?\n/i;
/** Scoped status labels such as `sf:status:planned` or `team:status:in_progress`. */
const scopedLabel = /^[a-z0-9_.-]+:(status|kind|priority):(.+)$/;
const externalColumns: Record<string, ColumnId> = {
  inbox: "intake", intake: "intake", planned: "ready", ready: "ready", in_progress: "building",
  building: "building", in_review: "in_review", done: "done"
};

export function cardMarker(id: string): string {
  return `<!-- factory:card=${id} -->`;
}

export function publishedBody(card: { id: string; kind: CardKind; priority: Priority; body: string }): string {
  return `${cardMarker(card.id)}\nKind: ${card.kind}\nPriority: ${card.priority}\n\n${card.body}`;
}

export function toIssueLink({ number, url, state, labels, updatedAt }: GithubIssueRemote): IssueLink {
  return { number, url, state, labels, updatedAt };
}

export async function syncProduct(
  store: FactoryStore, gateway: Pick<GithubGateway, "listIssues">, manifest: FactoryManifest
): Promise<SyncResponse> {
  const { issues, source } = await gateway.listIssues(manifest);
  const openIssues = issues.filter((issue) => issue.state === "open");
  const openNumbers = new Set(openIssues.map(({ number }) => number));
  const productSlug = manifest.product.slug;
  let imported = 0;
  let updated = 0;
  for (const remote of openIssues) {
    const markerId = remote.body.match(markerPattern)?.[1];
    const marked = markerId ? store.getCard(markerId) : null;
    const markerMatches = marked?.productSlug === productSlug && (!marked.issue || !openNumbers.has(marked.issue.number));
    const existing = store.findCardByIssueNumber(productSlug, remote.number) ?? (markerMatches ? marked : null);
    const labels = remote.labels.map((label) => label.toLowerCase());
    const issue = toIssueLink(remote);
    const header = remote.body.match(headerPattern);
    const markedKind = header?.[1]?.toLowerCase() as CardKind | undefined;
    const scoped = (scope: "status" | "kind" | "priority") => labels.flatMap((label) => {
      const match = scopedLabel.exec(label);
      return match && match[1] === scope ? [match[2]!] : [];
    });
    const scopedKinds = scoped("kind");
    const kind = labels.includes("bug") || scopedKinds.includes("bug") ? "bug"
      : labels.includes("enhancement") || scopedKinds.some((k) => k === "idea" || k === "feature" || k === "enhancement") ? "feature"
        : scopedKinds.includes("chore") ? "chore"
          : markedKind && CARD_KINDS.includes(markedKind) ? markedKind : "chore";
    const priority = (["high", "medium", "low"] as const).find((p) => scoped("priority").includes(p))
      ?? (remote.body.match(/^Priority:\s*(high|medium|low)\s*$/im)?.[1]?.toLowerCase() as Priority | undefined)
      ?? "none";
    const title = remote.title;
    const body = header ? remote.body.slice(header[0].length) : remote.body.replace(markerPattern, "").trim();
    const labelSync = manifest.github.labelPolicy === "read-only" ? "read-only" : existing?.labelSync ?? "not-applicable";

    if (existing) {
      const contentChanged = existing.title !== title || existing.body !== body;
      const changes = {
        title,
        body,
        kind,
        priority,
        issue,
        labelSync,
        ...(contentChanged ? { planApproval: "none" as const } : {})
      };
      if (Object.entries(changes).some(([key, value]) => JSON.stringify(existing[key as keyof typeof changes]) !== JSON.stringify(value))) {
        store.updateCard(existing.id, changes);
        updated++;
      }
      continue;
    }
    const column = COLUMN_IDS.find((id) => {
      const label = manifest.github.labelMap.column[id]?.toLowerCase();
      return !!label && labels.includes(label);
    }) ?? scoped("status")
      .map((status) => externalColumns[status])
      .find(Boolean) ?? "intake";
    const card = store.createCard({
      id: markerId && !marked ? markerId : randomUUID(), productSlug, boardId: "global", paths: [],
      route: manifest.route, title, body, kind, priority, issue, labelSync, column
    });
    store.recordActivity({ productSlug, cardId: card.id, cardTitle: title, kind: "card_created", summary: "Imported from GitHub." });
    imported++;
  }
  const syncedAt = new Date().toISOString();
  store.setLastSynced(productSlug, syncedAt);
  return { imported, updated, totalOpenIssues: openIssues.length, syncedAt, source };
}
