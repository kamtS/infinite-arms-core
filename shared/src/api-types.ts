import type {
  BoardAdapterKind,
  BoardFilter,
  BoardWithCounts,
  Card,
  CardKind,
  ColumnId,
  LabelPolicy,
  PlanApprovalState,
  Priority,
  ProviderHealth,
  RouteConfig,
  Run,
  RunArtifacts,
  RunMode,
  WorkerActiveRunSummary,
  WorkerStatus
} from "./domain.js";
import type { FactoryManifest } from "./manifest.js";
import type { CardSupportMeta, SupportConfig, SupportTicketSubmission } from "./support.js";

export interface ApiErrorBody {
  error: string;
  code: string;
  status: number;
}

export interface HealthResponse {
  ok: true;
  mode: "demo" | "live";
}

export interface ProductSummary {
  slug: string;
  name: string;
  repo: string;
  checkout: string;
  defaultBranch: string;
  boardAdapter: BoardAdapterKind;
  labelPolicy: LabelPolicy;
  mode: "demo" | "live";
  openCardCount: number;
  lastSyncedAt: string | null;
}

export interface ProductsResponse {
  products: ProductSummary[];
}

export interface WrapProductRequest {
  slug: string;
  name: string;
  repo: string;
  checkout: string;
  defaultBranch: string;
}

export interface ProductDetailResponse {
  manifest: FactoryManifest;
  checkoutExists: boolean;
  lastSyncedAt: string | null;
}

export interface UpdateProductRouteRequest {
  route: RouteConfig;
  applyToIdleCards?: boolean;
}

export interface UpdateProductRouteResponse {
  manifest: FactoryManifest;
  updatedCards: number;
  skippedActiveCards: number;
}

export interface BoardsResponse {
  boards: BoardWithCounts[];
}

export interface CreateBoardRequest {
  name: string;
  filter: BoardFilter;
  verify?: string[];
}

export interface UpdateBoardRequest {
  name?: string;
  filter?: BoardFilter;
  verify?: string[];
}

export interface CardsResponse {
  cards: Card[];
}

export interface CreateCardRequest {
  boardId?: string;
  kind: CardKind;
  priority?: Priority;
  title: string;
  body: string;
  paths?: string[];
}

export interface UpdateCardRequest {
  column?: ColumnId;
  priority?: Priority;
  kind?: CardKind;
  title?: string;
  body?: string;
  boardId?: string;
  paths?: string[];
  route?: RouteConfig;
  planApproval?: PlanApprovalState;
  /** When approving, reject a plan that has since been replaced. */
  planRunId?: string;
  /** Accept one suggested card as part of this plan's approved scope. */
  bundleCardId?: string | null;
}

/** Allow one oversized saved plan revision to proceed. `planRunId` must be the revision the person reviewed. */
export interface GrantSizeExceptionRequest {
  planRunId: string;
  grantedBy: string;
}

export interface CardDetailResponse {
  card: Card;
  runs: Run[];
}

export interface StartRunRequest {
  mode?: RunMode;
  dryRun?: boolean;
  publishPr?: boolean;
  remote?: boolean;
}

export interface RunDetailResponse {
  run: Run;
  artifacts: RunArtifacts;
}

export interface ProvidersResponse {
  providers: ProviderHealth[];
  workersEnabled?: boolean;
}

export interface WorkerSummary {
  id: string;
  name: string;
  status: WorkerStatus;
  capabilities: Record<string, unknown>;
  capacity: {
    maxConcurrentRuns: number;
    activeRuns: number;
  };
  activeRuns: WorkerActiveRunSummary[];
  enrolledAt: string;
  lastHeartbeatAt: string | null;
  lastHeartbeatAgeSeconds: number | null;
  revokedAt: string | null;
}

export interface WorkersResponse {
  workers: WorkerSummary[];
}

export interface SyncResponse {
  imported: number;
  updated: number;
  totalOpenIssues: number;
  syncedAt: string;
  source: "demo" | "github_api" | "gh_cli" | "trello" | "asana" | "builtin";
}

export interface DigestPreviewResponse {
  productSlug: string;
  productName: string;
  cadence: "daily" | "weekly";
  windowLabel: string;
  subject: string;
  markdown: string;
  html: string;
  transport: "resend" | "local" | "off";
  transportNote: string;
}

export interface DigestSendResponse {
  status: "sent" | "not_configured" | "failed";
  detail: string;
  localCapture: boolean;
}

export interface UpdateProductSupportRequest {
  support: SupportConfig;
}

export interface UpdateProductSupportResponse {
  manifest: FactoryManifest;
}

export interface SubmitSupportTicketRequest extends SupportTicketSubmission {}

export interface SubmitSupportTicketResponse {
  card: Card;
  grouped: boolean;
  triage: CardSupportMeta;
  autoPlanEligible: boolean;
}

export interface SupportSnippetsResponse {
  productSlug: string;
  productName: string;
  repo: string;
  support: SupportConfig;
  widgetScriptPath: string;
  snippets: {
    htmlDropdown: string;
    htmlFloating: string;
    nextjsRoute: string;
    expressRoute: string;
    cloudflareWorker: string;
  };
}
