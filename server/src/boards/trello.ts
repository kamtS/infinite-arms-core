import { COLUMN_IDS, type Card, type FactoryManifest } from "@infinite-arms/shared";
import { checkExternalApproval, type BoardAction } from "./approval.js";
import type { FactoryStore } from "../contracts.js";
import type { PendingPlanLoader } from "../orchestrator/plan-scope.js";
import {
  boardPath, externalCardId, planComment,
  readJson, remoteRequest, resolveColumn, resultComment, trackExternalCards,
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

export function createTrelloBoardAdapter(
  store: FactoryStore, options: RemoteBoardOptions & { pendingPlan?: PendingPlanLoader } = {}
): ExternalBoardAdapter {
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
      await comment(card, planComment(markdown, env, card.planRunId));
    },
    checkApproval(manifest, card) {
      return checkExternalApproval(store, manifest, card, {
        source: "Trello",
        readyId: async () => resolveColumn(manifest, "ready", await lists(manifest)),
        async actions() {
          const id = externalCardId(card, "trello");
          if (!id) return [];
          const path = `/cards/${encodeURIComponent(id)}/actions`;
          const actions = await readJson<TrelloAction[]>("Trello", await request(path, "GET", {
            filter: "updateCard:idList,updateCard:name,updateCard:desc,commentCard", limit: "25"
          }));
          return actions.flatMap<BoardAction>(({ type, data, memberCreator }) => {
            const identities = [memberCreator?.username];
            if (type === "commentCard") return [{ kind: "comment", text: data?.text ?? "", identities }];
            if (type !== "updateCard") return [];
            if (data?.old?.name !== undefined || data?.old?.desc !== undefined) return [{ kind: "edit" }];
            return [{ kind: "move", destination: data?.listAfter?.id, identities }];
          });
        }
      }, options.pendingPlan);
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
