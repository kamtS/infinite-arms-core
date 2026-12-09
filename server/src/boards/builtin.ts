import type { BoardAdapter, FactoryStore } from "../contracts.js";

export const checkLocalApproval: BoardAdapter["checkApproval"] = async (_manifest, card) => {
  const approved = card.planApproval === "approved";
  return {
    approved,
    approver: null,
    reason: approved ? "Plan approved in the local store." : "Plan awaiting local approval."
  };
};

export function createBuiltinBoardAdapter(store: FactoryStore): BoardAdapter {
  return {
    kind: "builtin",
    async syncCards(manifest) {
      const slug = manifest.product.slug;
      const totalOpenIssues = store.listCards(slug).filter((card) => card.column !== "done").length;
      const syncedAt = new Date().toISOString();
      store.setLastSynced(slug, syncedAt);
      return { imported: 0, updated: 0, totalOpenIssues, syncedAt, source: "builtin" };
    },
    async postPlanCard() {},
    checkApproval: checkLocalApproval,
    async moveCard() {},
    async postResult() {}
  };
}
