import { COLUMN_IDS, type Card, type FactoryManifest } from "@infinite-arms/shared";
import type { FactoryStore } from "../contracts.js";
import {
  boardPath, externalCardId, isApprovalComment, normalize, NO_APPROVERS, NOT_APPROVED, planComment,
  readJson, rejected, remoteRequest, resolveColumn, resultComment, trackExternalCards,
  type ExternalBoardAdapter, type RemoteBoardOptions
} from "./external.js";

interface TrelloList { id: string; name: string }
interface TrelloCard { id: string; name: string; desc?: string; idList: string; closed?: boolean }
interface TrelloAction {
  type: string;
  date?: string;
  memberCreator?: { username?: string };
  data?: { text?: string; listAfter?: { id?: string }; old?: { name?: string; desc?: string } };
}

export function createTrelloBoardAdapter(store: FactoryStore, options: RemoteBoardOptions = {}): ExternalBoardAdapter {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const cards = trackExternalCards(store, "trello");

  async function request(path: string, method = "GET", query?: Record<string, string>, body?: Record<string, string>) {
    const key = env.TRELLO_API_KEY;
    const token = env.TRELLO_API_TOKEN;
    if (!key?.trim() || !token?.trim()) throw new Error("Trello requires TRELLO_API_KEY and TRELLO_API_TOKEN.");
    const url = new URL(`https://api.trello.com/1${path}`);
    url.search = new URLSearchParams(query).toString();
    return remoteRequest("Trello", fetchImpl, url, {
      method,
      headers: {
        Authorization: `OAuth oauth_consumer_key="${key}", oauth_token="${token}"`,
        ...(body && { "Content-Type": "application/json" })
      },
      body: JSON.stringify(body),
      signal: options.signal
    });
  }

  const lists = async (manifest: FactoryManifest) =>
    readJson<TrelloList[]>("Trello", await request(`/boards/${boardPath(manifest)}/lists`, "GET", { filter: "open" }));

  async function comment(card: Card, text: string) {
    const id = externalCardId(card, "trello");
    if (!id) return;
    await request(`/cards/${encodeURIComponent(id)}/actions/comments`, "POST", undefined, { text });
  }

  return {
    kind: "trello",
    hasSyncedCard: cards.hasSyncedCard,
    async syncCards(manifest) {
      const path = `/boards/${boardPath(manifest)}/cards`;
      const [destinations, remoteCards] = await Promise.all([
        lists(manifest),
        request(path, "GET", { filter: "open" }).then((response) => readJson<TrelloCard[]>("Trello", response))
      ]);
      const columns = new Map(COLUMN_IDS.map((column) => [resolveColumn(manifest, column, destinations), column]));
      const openCards = remoteCards.filter((card) => !card.closed);
      return cards.sync(manifest, openCards.flatMap((card) => {
        const column = columns.get(card.idList);
        return column ? [{ id: card.id, column, title: card.name, description: card.desc }] : [];
      }), openCards.length);
    },
    async postPlanCard(_manifest, card, markdown) {
      await comment(card, planComment(markdown, env));
    },
    async checkApproval(manifest, card) {
      const approvers = new Set(manifest.board.approvers.map(normalize).filter(Boolean));
      if (!approvers.size) return rejected(NO_APPROVERS);
      const id = externalCardId(card, "trello");
      if (!id) return rejected("Card has no Trello ID.");
      const path = `/cards/${encodeURIComponent(id)}/actions`;
      const actions = await readJson<TrelloAction[]>("Trello", await request(path, "GET", {
        filter: "updateCard:idList,updateCard:name,updateCard:desc,commentCard", limit: "25"
      }));
      // Trello returns actions newest-first. Only consider actions that occurred
      // strictly after the latest content edit or posted Plan Card marker.
      const recent: TrelloAction[] = [];
      for (const action of actions) {
        const isContentEdit =
          action.type === "updateCard" &&
          (action.data?.old?.name !== undefined || action.data?.old?.desc !== undefined);
        const isPlanPost =
          action.type === "commentCard" &&
          typeof action.data?.text === "string" &&
          action.data.text.includes("<!-- infinite-arms:plan -->");
        if (isContentEdit || isPlanPost) break;
        recent.push(action);
      }
      const allowed = recent.filter((action) => {
        const username = action.memberCreator?.username;
        return username && approvers.has(normalize(username));
      });
      const approval = allowed.find((action) => action.type === "commentCard" && isApprovalComment(action.data?.text));
      if (approval) return { approved: true, approver: approval.memberCreator!.username!, reason: "Approved in a Trello comment." };

      const moves = allowed.filter((action) => action.type === "updateCard" && action.data?.listAfter?.id);
      if (moves.length) {
        const ready = resolveColumn(manifest, "ready", await lists(manifest));
        const move = moves.find((action) => action.data?.listAfter?.id === ready);
        if (move) return { approved: true, approver: move.memberCreator!.username!, reason: "Moved to Ready by a Trello approver." };
      }
      return rejected(NOT_APPROVED);
    },
    async moveCard(manifest, card, column) {
      const id = externalCardId(card, "trello");
      if (!id) return;
      const idList = resolveColumn(manifest, column, await lists(manifest));
      if (!idList) throw new Error(`Trello requires a unique list for board.columnMap.${column}.`);
      await request(`/cards/${encodeURIComponent(id)}`, "PUT", undefined, { idList });
    },
    async postResult(_manifest, card, result) {
      await comment(card, resultComment(result, env));
    }
  };
}
