import type {
  ArtifactName,
  BoardAdapterKind,
  BoardDef,
  BoardWithCounts,
  Card,
  CardKind,
  CardSupportMeta,
  ColumnId,
  DigestPreviewResponse,
  DigestSendResponse,
  FactoryManifest,
  IssueLink,
  LabelSyncState,
  PlanApprovalState,
  Priority,
  ProviderHealth,
  ProviderId,
  RouteConfig,
  RouteRole,
  RouteSlot,
  Run,
  RunArtifacts,
  RunMode,
  RunStatus,
  SyncResponse
} from "@infinite-arms/shared";

export interface RunEventRecord {
  runId: string;
  seq: number;
  event: "phase" | "log" | "artifact" | "done";
  data: Record<string, unknown>;
  createdAt: string;
}

export interface ActivityRecord {
  id: string;
  productSlug: string;
  cardId: string;
  cardTitle: string;
  kind: "column_change" | "run_finished" | "card_created" | "issue_published" | "plan_approved" | "support_ticket" | "support_grouped";
  summary: string;
  fromColumn?: ColumnId;
  toColumn?: ColumnId;
  runStatus?: RunStatus;
  verdict?: "PASS" | "FAIL" | null;
  prUrl?: string | null;
  createdAt: string;
}

export interface OutboxRecord {
  id: string;
  productSlug: string;
  cadence: "daily" | "weekly";
  status: "sent" | "not_configured" | "failed";
  detail: string;
  markdown: string;
  createdAt: string;
}

export interface FactoryStore {
  close(): void;
  transaction<T>(write: () => T): T;

  // Products
  upsertProduct(manifest: FactoryManifest): void;
  listProducts(): Array<{ manifest: FactoryManifest; lastSyncedAt: string | null }>;
  getProduct(slug: string): { manifest: FactoryManifest; lastSyncedAt: string | null } | null;
  setLastSynced(slug: string, syncedAt: string): void;

  // Boards
  listBoards(productSlug: string): BoardWithCounts[];
  getBoard(productSlug: string, boardId: string): BoardDef | null;
  createBoard(productSlug: string, board: BoardDef): BoardDef;
  updateBoard(productSlug: string, boardId: string, patch: Partial<Pick<BoardDef, "name" | "filter" | "verify">>): BoardDef | null;
  deleteBoard(productSlug: string, boardId: string): boolean;

  // Cards
  listCards(productSlug: string, boardId?: string): Card[];
  getCard(cardId: string): Card | null;
  findCardByIssueNumber(productSlug: string, issueNumber: number): Card | null;
  createCard(input: {
    id: string;
    productSlug: string;
    boardId: string;
    column: ColumnId;
    priority: Priority;
    kind: CardKind;
    title: string;
    body: string;
    paths: string[];
    issue: IssueLink | null;
    route: RouteConfig;
    labelSync: LabelSyncState;
    support?: CardSupportMeta | null;
  }): Card;
  updateCard(
    cardId: string,
    patch: Partial<{
      boardId: string;
      column: ColumnId;
      priority: Priority;
      kind: CardKind;
      title: string;
      body: string;
      paths: string[];
      issue: IssueLink | null;
      route: RouteConfig;
      planApproval: PlanApprovalState;
      planRunId: string | null;
      bundleCardId: string | null;
      prUrl: string | null;
      labelSync: LabelSyncState;
      latestRunStatus: RunStatus | null;
      latestVerdict: "PASS" | "FAIL" | null;
      latestError: string | null;
      support: CardSupportMeta | null;
    }>
  ): Card | null;
  countOpenPrCards(productSlug: string): number;
  countActiveBuilds(productSlug: string): number;
  countRecentRuns?(productSlug: string, mode: RunMode, sinceIso: string): number;

  // Runs & Events
  listRunsForCard(cardId: string, limit?: number): Run[];
  getRun(runId: string): Run | null;
  getActiveRunForCard(cardId: string): Run | null;
  createRun(run: Run): Run;
  updateRun(
    runId: string,
    patch: Partial<
      Pick<
        Run,
        "status" | "baseSha" | "planDigest" | "headSha" | "prUrl" | "verdict" | "error" | "startedAt" | "finishedAt"
      >
    >
  ): Run | null;
  appendRunEvent(
    runId: string,
    event: RunEventRecord["event"],
    data: Record<string, unknown>
  ): RunEventRecord;
  lastRunEventAt(runId: string): string | null;
  listRunEvents(runId: string, afterSeq?: number): RunEventRecord[];

  // Activity & Outbox & Idempotency
  recordActivity(entry: Omit<ActivityRecord, "id" | "createdAt">): ActivityRecord;
  listActivity(productSlug: string, sinceIso: string): ActivityRecord[];
  recordOutbox(entry: Omit<OutboxRecord, "id" | "createdAt">): OutboxRecord;
  listOutbox(productSlug: string, limit?: number): OutboxRecord[];
  getIdempotency(key: string): { requestHash: string; responseJson: string } | null;
  saveIdempotency(key: string, requestHash: string, responseJson: string): void;
}

export interface GithubIssueRemote {
  number: number;
  title: string;
  body: string;
  url: string;
  state: "open" | "closed";
  labels: string[];
  updatedAt: string;
}

export interface GithubGateway {
  readonly mode: "demo" | "live";
  listIssues(manifest: FactoryManifest): Promise<{
    issues: GithubIssueRemote[];
    source: SyncResponse["source"];
  }>;
  syncProduct(manifest: FactoryManifest): Promise<SyncResponse>;
  publishCard(manifest: FactoryManifest, card: Card): Promise<{
    issue: IssueLink;
    labelSync: LabelSyncState;
  }>;
  syncCardLabels(manifest: FactoryManifest, card: Card): Promise<LabelSyncState>;
  countOpenFactoryPrs(manifest: FactoryManifest): Promise<number>;
  commentOnIssue?(manifest: FactoryManifest, issueNumber: number, body: string): Promise<void>;
}

export interface ProviderRunContext {
  role: RouteRole;
  provider: ProviderId;
  model: string | null;
  cwd: string;
  prompt: string;
  readOnly: boolean;
  signal: AbortSignal;
  onLog: (stream: "stdout" | "stderr", text: string) => void;
  cardTitle?: string;
  productSlug?: string;
}

export interface ProviderExecutionResult {
  ok: boolean;
  output: string;
  exitCode: number;
  provider: ProviderId;
  model: string | null;
  authMode: "subscription" | "api_key" | "demo";
  blockedReason?: string;
  simulated?: boolean;
}

export interface ProviderRegistry {
  discover(): ProviderHealth[];
  getHealth(id: ProviderId): ProviderHealth;
  run(ctx: ProviderRunContext): Promise<ProviderExecutionResult>;
}

export interface StartRunOptions {
  /** One-off planner override, accepted only for plan runs. */
  planner?: RouteSlot;
  mode?: RunMode;
  dryRun?: boolean;
  publishPr?: boolean;
}

export interface BoardApprovalResult {
  approved: boolean;
  approver: string | null;
  reason: string;
}

export interface BoardAdapter {
  readonly kind: BoardAdapterKind;
  syncCards(manifest: FactoryManifest): Promise<SyncResponse>;
  postPlanCard(manifest: FactoryManifest, card: Card, planMarkdown: string): Promise<void>;
  checkApproval(manifest: FactoryManifest, card: Card): Promise<BoardApprovalResult>;
  moveCard(manifest: FactoryManifest, card: Card, column: ColumnId): Promise<void>;
  postResult(
    manifest: FactoryManifest,
    card: Card,
    result: { status: RunStatus; verdict: "PASS" | "FAIL" | null; prUrl: string | null; summary: string }
  ): Promise<void>;
}

export interface Orchestrator {
  isPlanCurrent?(card: Card): boolean;
  /** Markdown for the pending plan offered for approval, if any. */
  pendingPlanForCard?(card: Card): string | null;
  startRun(cardId: string, options?: StartRunOptions): Promise<Run>;
  cancelRun(runId: string): boolean;
  cancelAllActiveRuns?(): void;
  getRunArtifacts(runId: string): RunArtifacts;
  readArtifact(runId: string, name: ArtifactName): string | null;
  subscribe(runId: string, listener: (ev: RunEventRecord) => void): () => void;
}

export interface DigestService {
  preview(manifest: FactoryManifest, cadence: "daily" | "weekly", now?: Date): DigestPreviewResponse;
  send(manifest: FactoryManifest, cadence: "daily" | "weekly", now?: Date): Promise<DigestSendResponse>;
}
