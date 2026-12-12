import { randomUUID } from "node:crypto";
import {
  CARD_KINDS, COLUMN_IDS, PRIORITIES,
  type CardKind, type ColumnId, type FactoryManifest, type IssueLink, type Priority, type SyncResponse
} from "@infinite-arms/shared";
import type { FactoryStore, GithubGateway, GithubIssueRemote } from "../contracts.js";

const markerPattern = /^<!-- factory:card=([\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}) -->/i;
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

function issueFields(remote: GithubIssueRemote, { labelMap }: FactoryManifest["github"]) {
  const labels = new Set(remote.labels.map(label => label.toLowerCase()));
  const mapped = <T extends string>(keys: readonly T[], map: Record<T, string | null>) =>
    keys.find(key => !!map[key] && labels.has(map[key]!.toLowerCase()));
  const scoped = { kind: new Set<string>(), priority: new Set<string>(), status: new Set<string>() };
  for (const label of labels) {
    const match = scopedLabel.exec(label);
    if (match) scoped[match[1] as keyof typeof scoped].add(match[2]!);
  }
  const header = remote.body.match(headerPattern);
  const kindFromLabel = (): CardKind => {
    if (labels.has("bug") || scoped.kind.has("bug")) return "bug";
    if (labels.has("enhancement") || ["idea", "feature", "enhancement"].some(key => scoped.kind.has(key))) return "feature";
    if (scoped.kind.has("chore")) return "chore";
    return (header?.[1]?.toLowerCase() as CardKind | undefined) ?? "chore";
  };
  const kind = mapped(CARD_KINDS, labelMap.kind) ?? kindFromLabel();
  const priority = mapped(PRIORITIES, labelMap.priority)
    ?? (["high", "medium", "low"] as const).find(p => scoped.priority.has(p))
    ?? (remote.body.match(/^Priority:\s*(high|medium|low)\s*$/im)?.[1]?.toLowerCase() as Priority | undefined)
    ?? "none";
  const status = [...scoped.status].find(key => Object.hasOwn(externalColumns, key));
  const column = mapped(COLUMN_IDS, labelMap.column) ?? (status ? externalColumns[status] : undefined) ?? "intake";
  const body = header ? remote.body.slice(header[0].length) : remote.body.replace(markerPattern, "").trim();
  return { title: remote.title, body, kind, priority, column, issue: toIssueLink(remote) };
}

export async function syncProduct(
  store: FactoryStore, gateway: Pick<GithubGateway, "listIssues">, manifest: FactoryManifest
): Promise<SyncResponse> {
  // Do not close a link created by another request while GitHub was responding.
  const prior = store.listCards(manifest.product.slug).flatMap(card =>
    card.issue?.state === "open" ? [{ id: card.id, number: card.issue.number }] : []
  );
  const { issues, source } = await gateway.listIssues(manifest);
  return store.transaction(() => mergeIssues(store, manifest, issues, source, prior));
}

function mergeIssues(
  store: FactoryStore, manifest: FactoryManifest, issues: GithubIssueRemote[], source: SyncResponse["source"],
  prior: Array<{ id: string; number: number }>
): SyncResponse {
  const openIssues = issues.filter((issue) => issue.state === "open");
  const openNumbers = new Set(openIssues.map(({ number }) => number));
  const productSlug = manifest.product.slug;
  let imported = 0;
  let updated = 0;
  for (const remote of openIssues) {
    const markerId = remote.body.match(markerPattern)?.[1];
    const marked = markerId ? store.getCard(markerId) : null;
    // A publish can succeed remotely before its response is saved locally.
    // Only recover the exact draft. A copied marker never relinks another issue.
    const markerMatches = marked?.productSlug === productSlug && !marked.issue
      && marked.title === remote.title && publishedBody(marked) === remote.body;
    const existing = store.findCardByIssueNumber(productSlug, remote.number) ?? (markerMatches ? marked : null);
    const { title, body, kind, priority, column, issue } = issueFields(remote, manifest.github);
    const labelSync = manifest.github.labelPolicy === "read-only" ? "read-only" : existing?.labelSync ?? "not-applicable";

    if (existing) {
      const changes = { title, body, kind, priority, issue, labelSync };
      if (Object.entries(changes).some(([key, value]) => JSON.stringify(existing[key as keyof typeof changes]) !== JSON.stringify(value))) {
        store.updateCard(existing.id, changes);
        updated++;
      }
      continue;
    }
    const card = store.createCard({
      id: randomUUID(), productSlug, boardId: "global", paths: [],
      route: manifest.route, title, body, kind, priority, issue, labelSync, column
    });
    store.recordActivity({ productSlug, cardId: card.id, cardTitle: title, kind: "card_created", summary: "Imported from GitHub." });
    imported++;
  }
  // A full live sync lists every open issue. Preserve local columns, but
  // retire approvals for issues closed or removed since the previous sync.
  if (source !== "demo") {
    for (const { id, number } of prior) {
      if (openNumbers.has(number)) continue;
      const card = store.getCard(id);
      if (card?.issue?.state !== "open" || card.issue.number !== number) continue;
      store.updateCard(card.id, { issue: { ...card.issue, state: "closed" }, planApproval: "none" });
      updated++;
    }
  }
  const syncedAt = new Date().toISOString();
  store.setLastSynced(productSlug, syncedAt);
  return { imported, updated, totalOpenIssues: openIssues.length, syncedAt, source };
}
