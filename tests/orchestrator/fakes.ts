import { readFileSync } from "node:fs";
import path from "node:path";
import {
  parseManifest,
  isActiveRunStatus,
  type BoardDef,
  type Card,
  type FactoryManifest,
  type Run
} from "@infinite-arms/shared";
import type {
  ActivityRecord,
  FactoryStore,
  GithubGateway,
  RunEventRecord
} from "../../server/src/contracts.js";

const ROOT = path.resolve(__dirname, "../..");

/** Generic fixture products for orchestrator tests (never operator configs). */
export function loadConfig(name: "acme-storefront" | "northstar-portal", patch: (raw: any) => void = () => {}): FactoryManifest {
  const raw = JSON.parse(readFileSync(path.join(ROOT, "tests", "orchestrator", "fixtures", `${name}.factory.config.json`), "utf8"));
  patch(raw);
  return parseManifest(raw, { allowDemoRoute: true });
}

export function makeCard(overrides: Partial<Card> = {}): Card {
  const now = new Date().toISOString();
  return {
    id: "card_1",
    productSlug: "acme-storefront",
    boardId: "global",
    column: "ready",
    priority: "medium",
    kind: "bug",
    title: "Fix order receipt total",
    body: "The receipt shows the wrong total when a discount code is added.",
    paths: ["apps/storefront/src/receipt.ts"],
    issue: { number: 42, url: "https://github.com/acme-org/acme-storefront/issues/42", state: "open", labels: [], updatedAt: now },
    route: {
      planner: { provider: "claude", model: null },
      builder: { provider: "codex", model: null },
      reviewer: { provider: "tfcode", model: null }
    },
    planApproval: "none",
    prUrl: null,
    labelSync: "read-only",
    latestRunStatus: null,
    latestVerdict: null,
    latestError: null,
    createdAt: now,
    updatedAt: now,
    ...overrides
  };
}

export class FakeStore implements FactoryStore {
  products = new Map<string, { manifest: FactoryManifest; lastSyncedAt: string | null }>();
  cards = new Map<string, Card>();
  runs = new Map<string, Run>();
  events: RunEventRecord[] = [];
  activity: ActivityRecord[] = [];
  openPrCards = 0;

  constructor(manifest: FactoryManifest, cards: Card[]) {
    this.products.set(manifest.product.slug, { manifest, lastSyncedAt: null });
    for (const c of cards) this.cards.set(c.id, { ...c });
  }

  close(): void {}
  transaction<T>(write: () => T): T { return write(); }
  upsertProduct(manifest: FactoryManifest): void {
    this.products.set(manifest.product.slug, { manifest, lastSyncedAt: null });
  }
  listProducts() {
    return [...this.products.values()];
  }
  getProduct(slug: string) {
    return this.products.get(slug) ?? null;
  }
  setLastSynced(): void {}
  listBoards() {
    return [];
  }
  getBoard(productSlug: string, boardId: string): BoardDef | null {
    return this.products.get(productSlug)?.manifest.boards.find((b) => b.id === boardId) ?? null;
  }
  createBoard(_s: string, b: BoardDef) {
    return b;
  }
  updateBoard() {
    return null;
  }
  deleteBoard() {
    return false;
  }
  listCards(productSlug: string) {
    return [...this.cards.values()].filter((c) => c.productSlug === productSlug);
  }
  getCard(id: string) {
    const c = this.cards.get(id);
    return c ? { ...c } : null;
  }
  findCardByIssueNumber() {
    return null;
  }
  createCard(input: any): Card {
    const card = makeCard(input);
    this.cards.set(card.id, card);
    return card;
  }
  updateCard(id: string, patch: Partial<Card>) {
    const c = this.cards.get(id);
    if (!c) return null;
    const next = { ...c, ...patch, updatedAt: new Date().toISOString() };
    this.cards.set(id, next);
    return { ...next };
  }
  countActiveBuilds(slug: string) {
    return [...this.runs.values()].filter(r => r.productSlug === slug && ["building", "verifying", "reviewing"].includes(r.status)).length;
  }
  countOpenPrCards() {
    return this.openPrCards;
  }
  listRunsForCard(cardId: string, limit = 20) {
    return [...this.runs.values()]
      .filter((r) => r.cardId === cardId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit);
  }
  getRun(id: string) {
    const r = this.runs.get(id);
    return r ? { ...r } : null;
  }
  getActiveRunForCard(cardId: string) {
    return [...this.runs.values()].find((r) => r.cardId === cardId && isActiveRunStatus(r.status)) ?? null;
  }
  createRun(run: Run) {
    this.runs.set(run.id, { ...run });
    return { ...run };
  }
  updateRun(id: string, patch: Partial<Run>) {
    const r = this.runs.get(id);
    if (!r) return null;
    const next = { ...r, ...patch };
    this.runs.set(id, next);
    return { ...next };
  }
  appendRunEvent(runId: string, event: RunEventRecord["event"], data: Record<string, unknown>) {
    const seq = this.events.filter((e) => e.runId === runId).length + 1;
    const rec: RunEventRecord = { runId, seq, event, data, createdAt: new Date().toISOString() };
    this.events.push(rec);
    return rec;
  }
  lastRunEventAt(runId: string) {
    return this.listRunEvents(runId).at(-1)?.createdAt ?? null;
  }
  listRunEvents(runId: string, afterSeq = 0) {
    return this.events.filter((e) => e.runId === runId && e.seq > afterSeq);
  }
  recordActivity(entry: Omit<ActivityRecord, "id" | "createdAt">) {
    const rec = { ...entry, id: `act_${this.activity.length + 1}`, createdAt: new Date().toISOString() };
    this.activity.push(rec);
    return rec;
  }
  listActivity() {
    return this.activity;
  }
  recordOutbox(entry: any) {
    return { ...entry, id: "o", createdAt: "" };
  }
  listOutbox() {
    return [];
  }
  getIdempotency() {
    return null;
  }
  saveIdempotency(): void {}
  createWorkerEnrolment(): void {}
  enrolWorker() {
    return false;
  }
  getWorkerByTokenHash() {
    return null;
  }
  listWorkers() {
    return [];
  }
  listWorkerSummaries() {
    return [];
  }
  heartbeatWorker() {
    return null;
  }
  revokeWorker() {
    return false;
  }
  markRunRemote() {
    return false;
  }
  claimRun() {
    return null;
  }
  extendLeases(): void {}
  touchWorkerLease() {
    return false;
  }
  getWorkerRunControl() {
    return null;
  }
  failClaimedRun() {
    return false;
  }
  getRunLease() {
    return null;
  }
  requestRunCancel() {
    return "not_remote" as const;
  }
  listCancelRequests() {
    return [];
  }
  expireLeases() {
    return 0;
  }
  recordWorkerProgress() {
    return { outcome: "lease_lost" as const, lastSeq: 0 };
  }
  recordWorkerResult() {
    return "stale_result" as const;
  }
}

export function fakeGithub(mode: "demo" | "live", openPrs = 0): GithubGateway & { openPrs: number; syncedCards: Array<{ id: string; column: string }> } {
  return {
    mode,
    openPrs,
    syncedCards: [],
    async listIssues() {
      return { issues: [], source: "demo" as const };
    },
    async syncProduct() {
      return { imported: 0, updated: 0, totalOpenIssues: 0, syncedAt: "", source: "demo" as const };
    },
    async publishCard() {
      throw new Error("not used");
    },
    async syncCardLabels(_manifest, card) {
      this.syncedCards.push({ id: card.id, column: card.column });
      return "read-only" as const;
    },
    async countOpenFactoryPrs() {
      return this.openPrs;
    }
  };
}
