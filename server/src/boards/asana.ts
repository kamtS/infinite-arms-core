import { COLUMN_IDS, type Card, type FactoryManifest } from "@infinite-arms/shared";
import { checkExternalApproval, type BoardAction } from "./approval.js";
import type { FactoryStore } from "../contracts.js";
import type { PendingPlanLoader } from "../orchestrator/plan-scope.js";
import {
  boardPath, externalCardId, planComment,
  readJson, remoteRequest, resolveColumn, resultComment, trackExternalCards,
  type ExternalBoardAdapter, type RemoteBoardOptions, type RemoteCard
} from "./external.js";

interface AsanaSection { gid: string; name: string }
interface AsanaTask { gid: string; name: string; notes?: string; completed?: boolean }
interface AsanaStory {
  type?: string;
  text?: string;
  resource_subtype?: string;
  created_by?: { email?: string; gid?: string } | null;
  new_section?: { gid?: string } | null;
}

interface AsanaPage<T> {
  data: T[];
  next_page?: { offset: string } | null;
}

export function createAsanaBoardAdapter(
  store: FactoryStore, options: RemoteBoardOptions & { pendingPlan?: PendingPlanLoader } = {}
): ExternalBoardAdapter {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const cards = trackExternalCards(store, "asana");

  function request(path: string, method = "GET", query?: Record<string, string>, data?: Record<string, string>) {
    const token = env.ASANA_ACCESS_TOKEN;
    if (!token?.trim()) throw new Error("Asana requires ASANA_ACCESS_TOKEN.");
    const url = new URL(`https://app.asana.com/api/1.0${path}`);
    url.search = new URLSearchParams(query).toString();
    return remoteRequest("Asana", fetchImpl, url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(data && { "Content-Type": "application/json" })
      },
      body: data ? JSON.stringify({ data }) : undefined,
      signal: options.signal
    });
  }

  async function collection<T>(path: string, opt_fields?: string): Promise<T[]> {
    const items: T[] = [];
    const query: Record<string, string> = { limit: "100" };
    if (opt_fields) query.opt_fields = opt_fields;
    for (;;) {
      const page = await readJson<AsanaPage<T>>("Asana", await request(path, "GET", query));
      items.push(...page.data);
      if (!page.next_page?.offset) return items;
      query.offset = page.next_page.offset;
    }
  }

  const sections = async (manifest: FactoryManifest) =>
    (await collection<AsanaSection>(`/projects/${boardPath(manifest)}/sections`))
      .map(({ gid, name }) => ({ id: gid, name }));

  async function story(card: Card, text: string) {
    const id = externalCardId(card, "asana");
    if (!id) return;
    await request(`/tasks/${encodeURIComponent(id)}/stories`, "POST", undefined, { text });
  }

  return {
    kind: "asana",
    hasSyncedCard: cards.hasSyncedCard,
    async syncCards(manifest) {
      const destinations = await sections(manifest);
      const columns = new Map(COLUMN_IDS.map((column) => [resolveColumn(manifest, column, destinations), column]));
      const remoteCards = new Map<string, RemoteCard>();
      const openTasks = new Set<string>();
      for (const { id } of destinations) {
        const column = columns.get(id);
        const tasks = await collection<AsanaTask>(
          `/sections/${encodeURIComponent(id)}/tasks`, "name,notes,completed,permalink_url"
        );
        for (const task of tasks) {
          if (task.completed) continue;
          openTasks.add(task.gid);
          if (column) remoteCards.set(task.gid, { id: task.gid, column, title: task.name, description: task.notes });
        }
      }
      return cards.sync(manifest, [...remoteCards.values()], openTasks.size);
    },
    async postPlanCard(_manifest, card, markdown) {
      await story(card, planComment(markdown, env, card.planRunId));
    },
    checkApproval(manifest, card) {
      return checkExternalApproval(store, manifest, card, {
        source: "Asana",
        readyId: async () => resolveColumn(manifest, "ready", await sections(manifest)),
        async actions() {
          const id = externalCardId(card, "asana");
          if (!id) return [];
          const stories = await collection<AsanaStory>(
            `/tasks/${encodeURIComponent(id)}/stories`,
            "type,text,created_by.email,created_by.gid,resource_subtype,new_section.gid"
          );
          // Asana returns stories oldest-first, including across pages.
          return stories.reverse().flatMap<BoardAction>((entry) => {
            const identities = [entry.created_by?.email, entry.created_by?.gid];
            const subtype = entry.resource_subtype;
            if (subtype === "description_changed" || subtype === "name_changed") return [{ kind: "edit" }];
            if (subtype === "section_changed") return [{ kind: "move", destination: entry.new_section?.gid, identities }];
            if (subtype === "comment_added" || (!subtype && entry.type === "comment")) {
              return [{ kind: "comment", text: entry.text ?? "", identities }];
            }
            return [];
          });
        }
      }, options.pendingPlan);
    },
    async moveCard(manifest, card, column) {
      const task = externalCardId(card, "asana");
      if (!task) return;
      const gid = resolveColumn(manifest, column, await sections(manifest));
      if (!gid) throw new Error(`Asana requires a unique section for board.columnMap.${column}.`);
      await request(`/sections/${encodeURIComponent(gid)}/addTask`, "POST", undefined, { task });
    },
    async postResult(_manifest, card, result) {
      await story(card, resultComment(result, env));
    }
  };
}
