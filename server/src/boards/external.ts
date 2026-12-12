import { randomUUID } from "node:crypto";
import { COLUMN_IDS, type Card, type ColumnId, type FactoryManifest, type SyncResponse } from "@infinite-arms/shared";
import type { BoardAdapter, FactoryStore } from "../contracts.js";
import { normalize, planMarker, resultMarker } from "./approval.js";
import { redactTokens } from "../store/redact.js";

type ExternalKind = "trello" | "asana";

export interface RemoteBoardOptions {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

export interface ExternalBoardAdapter extends BoardAdapter {
  hasSyncedCard(card: Card): boolean;
}

export interface RemoteCard {
  id: string;
  column: ColumnId;
  title: string;
  description?: string | null;
}

interface Destination {
  id: string;
  name: string;
}

const markerPattern = /<!-- infinite-arms:(trello|asana)=([\w-]+) -->/g;

export function externalCardId(card: Card, source: ExternalKind): string | undefined {
  const [first] = card.body.matchAll(markerPattern);
  return first?.index === 0 && first[1] === source ? first[2] : undefined;
}

export function boardPath(manifest: FactoryManifest): string {
  if (!manifest.board.externalId) throw new Error("Missing board.externalId.");
  return encodeURIComponent(manifest.board.externalId);
}

export function resolveColumn(manifest: FactoryManifest, column: ColumnId, destinations: Destination[]): string | undefined {
  const name = normalize(manifest.board.columnMap[column]);
  if (COLUMN_IDS.some((other) => other !== column && normalize(manifest.board.columnMap[other]) === name)) return undefined;
  const matches = destinations.filter((destination) => normalize(destination.name) === name);
  return matches.length === 1 ? matches[0]?.id : undefined;
}

export function trackExternalCards(store: FactoryStore, source: ExternalKind) {
  const syncedCards = new Map<string, Set<string>>();

  return {
    hasSyncedCard(card: Card): boolean {
      return syncedCards.get(card.productSlug)?.has(card.id) ?? false;
    },
    sync(manifest: FactoryManifest, remoteCards: RemoteCard[], totalOpenIssues: number): SyncResponse {
      return store.transaction(() => merge(manifest, remoteCards, totalOpenIssues));
    }
  };

  function merge(manifest: FactoryManifest, remoteCards: RemoteCard[], totalOpenIssues: number): SyncResponse {
    const productSlug = manifest.product.slug;
    const existing = new Map(
      store.listCards(productSlug).map((card) => [externalCardId(card, source), card])
    );
    const seen = new Set<string>();
    let imported = 0;
    let updated = 0;
    for (const { id, column, title, description } of remoteCards) {
      const marker = `<!-- infinite-arms:${source}=${id} -->`;
      const cleanTitle = redactTokens(title);
      const text = description ? redactTokens(description.replace(markerPattern, "").trim()) : "";
      const body = text ? `${marker}\n\n${text}` : marker;
      const current = existing.get(id);
      if (current) {
        seen.add(current.id);
        const contentChanged = current.title !== cleanTitle || current.body !== body;
        if (current.column !== column || contentChanged) {
          store.updateCard(current.id, { column, title: cleanTitle, body });
          updated++;
        }
        continue;
      }
      const card = store.createCard({
        id: randomUUID(), productSlug, boardId: "global", column, title: cleanTitle, body,
        kind: "chore", priority: "none", paths: [], issue: null,
        route: manifest.route, labelSync: "not-applicable"
      });
      existing.set(id, card);
      seen.add(card.id);
      store.recordActivity({
        productSlug, cardId: card.id, cardTitle: cleanTitle, kind: "card_created",
        summary: `Imported from ${source === "trello" ? "Trello" : "Asana"}.`
      });
      imported++;
    }
    const syncedAt = new Date().toISOString();
    store.setLastSynced(productSlug, syncedAt);
    syncedCards.set(productSlug, seen);
    return { imported, updated, totalOpenIssues, syncedAt, source };
  }
}

export async function remoteRequest(
  service: string,
  fetchImpl: typeof fetch,
  url: URL,
  init: RequestInit
): Promise<Response> {
  let response: Response;
  try {
    const timeout = AbortSignal.timeout(15_000);
    const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    response = await fetchImpl(url, { ...init, redirect: "error", signal });
  } catch {
    throw new Error(`${service} request failed.`);
  }
  if (!response.ok) throw new Error(`${service} request failed (HTTP ${response.status}).`);
  return response;
}

export async function readJson<T>(service: string, response: Response): Promise<T> {
  try {
    return await response.json() as T;
  } catch {
    throw new Error(`${service} returned invalid JSON.`);
  }
}

export function redactBoardOutput(value: string, env = process.env): string {
  let text = redactTokens(value, env);
  for (const secret of [env.TRELLO_API_KEY, env.TRELLO_API_TOKEN, env.ASANA_ACCESS_TOKEN]) {
    if (secret?.trim()) text = text.replaceAll(secret, "[redacted]");
  }
  return text;
}

export function planComment(markdown: string, env: NodeJS.ProcessEnv, planRunId?: string | null): string {
  // Never fall back to publishing technical sections when the planner omits
  // the expected heading. Direct adapter callers may supply plain text.
  const lines = markdown.split(/\r?\n/);
  const start = lines.findIndex(line => /^##\s+Plain-English Summary\s*$/i.test(line));
  const boundary = (line: string) => /^\s*(?:#{1,6}\s|---)/.test(line);
  if (start === -1 && (planRunId || lines.some(boundary))) {
    throw new Error("Plan has no Plain-English Summary. Generate a fresh Plan Card.");
  }
  const section = lines.slice(start + 1);
  const end = section.findIndex(boundary);
  const summary = section.slice(0, end === -1 ? undefined : end).join("\n").trim();
  if (!summary) throw new Error("Plan summary is empty. Generate a fresh Plan Card.");
  const text = redactBoardOutput(summary, env);
  const message = `${planMarker(planRunId)}\nPlan Card\n\n${text}`;
  return message.slice(0, 14_000).replace(/[\uD800-\uDBFF]$/, "");
}

export function resultComment(result: Parameters<BoardAdapter["postResult"]>[2] & { runId?: string }, env: NodeJS.ProcessEnv): string {
  const lines = [`Build status: ${result.status}`, `Critic verdict: ${result.verdict ?? "Unavailable"}`];
  if (result.runId) lines.unshift(resultMarker(result.runId));
  const url = result.prUrl ? URL.parse(result.prUrl) : null;
  if (url?.protocol === "https:" && !url.username && !url.password) {
    lines.push(`Draft PR: ${url.origin}${url.pathname}`);
  }
  return redactBoardOutput(lines.join("\n"), env);
}
