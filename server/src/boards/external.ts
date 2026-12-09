import { randomUUID } from "node:crypto";
import { COLUMN_IDS, type Card, type ColumnId, type FactoryManifest, type SyncResponse } from "@infinite-arms/shared";
import type { BoardAdapter, BoardApprovalResult, FactoryStore } from "../contracts.js";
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

export const normalize = (value: string) => value.trim().toLowerCase();
const markerPattern = /<!-- infinite-arms:(trello|asana)=([\w-]+) -->/g;

export function externalCardId(card: Card, source: ExternalKind): string | undefined {
  return Array.from(card.body.matchAll(markerPattern)).find((match) => match[1] === source)?.[2];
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
            store.updateCard(current.id, {
              column,
              title: cleanTitle,
              body,
              ...(contentChanged ? { planApproval: "none" as const } : {})
            });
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
  };
}

export const NO_APPROVERS = "No board.approvers configured; refusing unattended approval.";
export const NOT_APPROVED = "No approval from a configured board approver.";

export function rejected(reason: string): BoardApprovalResult {
  return { approved: false, approver: null, reason };
}

export function isApprovalComment(text: unknown): boolean {
  return typeof text === "string" && /^\s*\/?approve(?:\s|$)/i.test(text);
}

export async function remoteRequest(
  service: string,
  fetchImpl: typeof fetch,
  url: URL,
  init: RequestInit
): Promise<Response> {
  let response: Response;
  try {
    response = await fetchImpl(url, { ...init, redirect: "error" });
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
  let text = redactTokens(value);
  for (const secret of [env.TRELLO_API_KEY, env.TRELLO_API_TOKEN, env.ASANA_ACCESS_TOKEN]) {
    if (secret?.trim()) text = text.replaceAll(secret, "[redacted]");
  }
  return text;
}

export function planComment(markdown: string, env: NodeJS.ProcessEnv): string {
  const summary = markdown.match(/^## Plain-English Summary\s*\r?\n([\s\S]*?)(?=\r?\n(?:---|## )|(?![\s\S]))/im)?.[1];
  const text = redactBoardOutput((summary || markdown).trim(), env);
  const message = `<!-- infinite-arms:plan -->\nPlan Card\n\n${text}`;
  return message.slice(0, 14_000).replace(/[\uD800-\uDBFF]$/, "");
}

export function resultComment(result: Parameters<BoardAdapter["postResult"]>[2], env: NodeJS.ProcessEnv): string {
  const lines = [`Build status: ${result.status}`, `Critic verdict: ${result.verdict ?? "Unavailable"}`];
  const url = result.prUrl ? URL.parse(result.prUrl) : null;
  if (url?.protocol === "https:" && !url.username && !url.password) {
    lines.push(`Draft PR: ${url.origin}${url.pathname}`);
  }
  return redactBoardOutput(lines.join("\n"), env);
}
