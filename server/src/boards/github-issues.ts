import type { BoardAdapter, FactoryStore, GithubGateway } from "../contracts.js";
import { checkLocalApproval } from "./builtin.js";

export function createGithubIssuesBoardAdapter(store: FactoryStore, github: GithubGateway): BoardAdapter {
  return {
    kind: "github-issues",
    syncCards: (manifest) => github.syncProduct(manifest),
    // Plan artifacts are already available locally. This gateway has no comment API.
    async postPlanCard() {},
    checkApproval: checkLocalApproval,
    async moveCard(manifest, card, column) {
      if (manifest.github.labelPolicy === "read-only") return;
      const labelSync = await github.syncCardLabels(manifest, { ...card, column });
      store.updateCard(card.id, { labelSync });
    },
    async postResult(manifest, card, result) {
      store.recordActivity({
        productSlug: manifest.product.slug,
        cardId: card.id,
        cardTitle: card.title,
        kind: "run_finished",
        summary: result.summary,
        runStatus: result.status,
        verdict: result.verdict,
        prUrl: result.prUrl
      });
    }
  };
}
