import { COLUMN_IDS, type Card, type FactoryManifest } from "@infinite-arms/shared";
import type { FactoryStore } from "../contracts.js";
import {
  boardPath, externalCardId, isApprovalComment, normalize, NO_APPROVERS, NOT_APPROVED, planComment,
  readJson, rejected, remoteRequest, resolveColumn, resultComment, trackExternalCards,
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

export function createAsanaBoardAdapter(store: FactoryStore, options: RemoteBoardOptions = {}): ExternalBoardAdapter {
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
      await story(card, planComment(markdown, env));
    },
    async checkApproval(manifest, card) {
      const approvers = new Set(manifest.board.approvers.map(normalize).filter(Boolean));
      if (!approvers.size) return rejected(NO_APPROVERS);
      const id = externalCardId(card, "asana");
      if (!id) return rejected("Card has no Asana task GID.");
      const stories = await collection<AsanaStory>(
        `/tasks/${encodeURIComponent(id)}/stories`,
        "type,text,created_by.email,created_by.gid,created_by.name,resource_subtype,new_section.gid"
      );
      // Asana returns stories oldest-first. Only consider stories after the latest
      // task title/description edit or posted Plan Card marker.
      let cutoff = -1;
      for (let i = 0; i < stories.length; i += 1) {
        const entry = stories[i]!;
        const isEdit = entry.resource_subtype === "description_changed" || entry.resource_subtype === "name_changed";
        const isPlanPost = typeof entry.text === "string" && entry.text.includes("<!-- infinite-arms:plan -->");
        if (isEdit || isPlanPost) cutoff = i;
      }
      const recentStories = stories.slice(cutoff + 1);
      const allowed = recentStories.flatMap((entry) => {
        const approver = [entry.created_by?.email, entry.created_by?.gid]
          .find((identity) => typeof identity === "string" && approvers.has(normalize(identity)));
        return approver ? [{ entry, approver }] : [];
      });
      const comment = allowed.find(({ entry }) => (
        (entry.resource_subtype === "comment_added" || (!entry.resource_subtype && entry.type === "comment"))
        && isApprovalComment(entry.text)
      ));
      if (comment) return { approved: true, approver: comment.approver, reason: "Approved in an Asana comment." };

      const moves = allowed.filter(({ entry }) => entry.resource_subtype === "section_changed" && entry.new_section?.gid);
      if (moves.length) {
        const ready = resolveColumn(manifest, "ready", await sections(manifest));
        const move = moves.find(({ entry }) => entry.new_section?.gid === ready);
        if (move) return { approved: true, approver: move.approver, reason: "Moved to Ready by an Asana approver." };
      }
      return rejected(NOT_APPROVED);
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
