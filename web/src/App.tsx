import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { RefreshCw, Sun, Moon, Eye, EyeOff, Plus, Mail, Cpu, LifeBuoy } from "lucide-react";
import type { CardKind, ProviderHealth, WorkerSummary } from "@infinite-arms/shared";
import { useWorkspace } from "./workspace";
import { api, errorMessage } from "./api";
import { BoardModal } from "./board-modal";
import { CardDrawer } from "./card-drawer";
import { Columns } from "./columns";
import { boardAdapterLabel, policyLabel, syncedLabel } from "./copy";
import { DigestDrawer } from "./digest-drawer";
import { IntakeDrawer } from "./intake";
import { ProvidersDrawer } from "./providers-drawer";
import { SupportDrawer } from "./support-drawer";
import {
  applyClientView,
  applyTheme,
  readClientView,
  readTheme,
  type ThemeName
} from "./theme";
import { WrapModal } from "./wrap-modal";

type UrlSelection = {
  product: string | null;
  board: string;
  card: string | null;
};

function readUrl(): UrlSelection {
  const params = new URLSearchParams(window.location.search);
  return {
    product: params.get("product"),
    board: params.get("board") || "global",
    card: params.get("card")
  };
}

function writeUrl(next: UrlSelection): void {
  const params = new URLSearchParams();
  if (next.product) params.set("product", next.product);
  if (next.board && next.board !== "global") params.set("board", next.board);
  if (next.card) params.set("card", next.card);
  const query = params.toString();
  const target = query ? `${window.location.pathname}?${query}` : window.location.pathname;
  window.history.replaceState(null, "", target);
}

export function App() {
  const initial = useMemo(() => readUrl(), []);
  const [theme, setTheme] = useState<ThemeName>(() => readTheme());
  const [clientView, setClientView] = useState<boolean>(() => readClientView());
  const [providers, setProviders] = useState<ProviderHealth[]>([]);
  const [workersEnabled, setWorkersEnabled] = useState(false);
  const [workers, setWorkers] = useState<WorkerSummary[]>([]);
  const [workersError, setWorkersError] = useState<string | null>(null);

  const [providersBusy, setProvidersBusy] = useState(false);
  const [providersError, setProvidersError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const [openCardId, setOpenCardId] = useState<string | null>(initial.card);
  const [intakeKind, setIntakeKind] = useState<CardKind | null>(null);
  const [digestOpen, setDigestOpen] = useState(false);
  const [supportOpen, setSupportOpen] = useState(false);
  const [providersOpen, setProvidersOpen] = useState(false);
  const [wrapOpen, setWrapOpen] = useState(false);
  const [boardModalOpen, setBoardModalOpen] = useState(false);

  const toastTimer = useRef<number | null>(null);
  const providersRequest = useRef(0);
  const workersRequest = useRef(0);

  const showToast = useCallback((message: string) => {
    setToast(message);
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 4500);
  }, []);

  const {
    products, selectedSlug, productDetail, boards, selectedBoard, cards, allCards, demo, loading,
    syncing, pageError, columnErrors, load, retry, selectBoard, syncProduct, moveCard, handleCardUpdated, saveRoute, saveSupport
  } = useWorkspace(initial, openCardId, showToast);
  const currentProduct = products.find((item) => item.slug === selectedSlug);
  const openCardSnapshot = allCards.find((item) => item.id === openCardId) ?? null;
  const ready = Boolean(selectedSlug) && !loading && !syncing;

  useEffect(() => () => {
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
  }, []);

  useEffect(() => {
    applyTheme(theme);
  }, [theme]);

  useEffect(() => {
    applyClientView(clientView);
    if (clientView) {
      setProvidersOpen(false);
      setSupportOpen(false);
    }
  }, [clientView]);

  useEffect(() => {
    if (loading) return;
    writeUrl({ product: selectedSlug, board: selectedBoard, card: openCardId });
  }, [loading, selectedSlug, selectedBoard, openCardId]);

  const loadProviders = useCallback(async () => {
    const id = ++providersRequest.current;
    setProvidersBusy(true);
    setProvidersError(null);
    setWorkersError(null);
    try {
      const res = await api.providers();
      if (id !== providersRequest.current) return;
      setProviders(res.providers);
      const enabled = Boolean(res.workersEnabled);
      setWorkersEnabled(enabled);
      if (enabled) {
        const wId = ++workersRequest.current;
        try {
          const workerRes = await api.workers();
          if (wId !== workersRequest.current) return;
          setWorkers(workerRes.workers);
        } catch (err) {
          if (wId === workersRequest.current) setWorkersError(errorMessage(err));
        }
      } else {
        workersRequest.current++;
        setWorkers([]);
      }
    } catch (err) {
      if (id === providersRequest.current) setProvidersError(errorMessage(err));
    } finally {
      if (id === providersRequest.current) setProvidersBusy(false);
    }
  }, []);

  const revokeWorker = useCallback(async (workerId: string) => {
    await api.revokeWorker(workerId);
    showToast("Revoked remote worker.");
    const wId = ++workersRequest.current;
    try {
      const workerRes = await api.workers();
      if (wId !== workersRequest.current) return;
      setWorkers(workerRes.workers);
      setWorkersError(null);
    } catch (err) {
      if (wId === workersRequest.current) setWorkersError(errorMessage(err));
    }
  }, [showToast]);

  useEffect(() => {
    void loadProviders();
    return () => {
      providersRequest.current++;
      workersRequest.current++;
    };
  }, [loadProviders]);

  function selectProduct(slug: string) {
    if (slug === "__wrap__") {
      setWrapOpen(true);
      return;
    }
    setOpenCardId(null);
    void load(slug, selectedBoard);
  }

  return (
    <div className="shell">
      <header className="topbar">
        <div className="topbar-row">
          <div className="brand-group">
            <div className="brand-lockup">
              <span className="wordmark">Infinite Arms</span>
              <span className="tagline">
                {clientView ? "· Your software maintenance crew" : "One sign-off."}
              </span>
            </div>
            {products.length > 0 ? (
              <label className="select-wrap" aria-label="Product">
                <select
                  className="product-select"
                  value={selectedSlug ?? ""}
                  onChange={(event) => selectProduct(event.target.value)}
                >
                  {products.map((p) => (
                    <option key={p.slug} value={p.slug}>
                      {p.name}
                    </option>
                  ))}
                  {!clientView ? <option value="__wrap__">+ Wrap new product…</option> : null}
                </select>
              </label>
            ) : (
              <button type="button" onClick={() => setWrapOpen(true)}>
                Wrap new product
              </button>
            )}
            {!clientView && currentProduct ? (
              <>
                <span className="badge" title="Board adapter">
                  {boardAdapterLabel(currentProduct.boardAdapter)}
                </span>
                <span className="badge" title={`GitHub label policy: ${currentProduct.labelPolicy}`}>
                  {currentProduct.repo} · {policyLabel(currentProduct.labelPolicy)}
                </span>
              </>
            ) : null}
          </div>

          <div className="utility-group">
            <button
              type="button"
              className={clientView ? "toggle active" : "toggle"}
              aria-pressed={clientView}
              aria-label="Client view"
              onClick={() => setClientView((v) => !v)}
            >
              {clientView ? <Eye size={16} strokeWidth={1.5} /> : <EyeOff size={16} strokeWidth={1.5} />}
              <span>Client view</span>
            </button>
            <button
              type="button"
              className="ghost icon-btn"
              aria-label={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
              onClick={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
            >
              {theme === "dark" ? <Sun size={16} strokeWidth={1.5} /> : <Moon size={16} strokeWidth={1.5} />}
              <span>{theme === "dark" ? "Light" : "Dark"}</span>
            </button>
          </div>
        </div>

        <div className="topbar-row secondary">
          <nav className="boards-nav" aria-label="Boards">
            {boards.map((b) => (
              <button
                key={b.id}
                type="button"
                className={selectedBoard === b.id ? "board-tab active" : "board-tab"}
                aria-current={selectedBoard === b.id ? "page" : undefined}
                disabled={loading || syncing}
                onClick={() => selectBoard(b.id)}
              >
                <span>{b.name}</span>
                <span className="count">{b.total}</span>
              </button>
            ))}
            {!clientView && ready ? (
              <button
                type="button"
                className="ghost board-add"
                aria-label="New feature board"
                onClick={() => setBoardModalOpen(true)}
              >
                <Plus size={16} strokeWidth={1.5} />
                <span>Feature board</span>
              </button>
            ) : null}
          </nav>

          <div className="actions-group">
            {selectedSlug && !loading ? (
              <>
                <button
                  type="button"
                  className="ghost"
                  aria-label="Sync board"
                  disabled={syncing}
                  onClick={() => void syncProduct()}
                  title={syncedLabel(productDetail?.lastSyncedAt)}
                >
                  <RefreshCw size={16} strokeWidth={1.5} className={syncing ? "spin" : ""} />
                  <span>{syncing ? "Syncing…" : syncedLabel(productDetail?.lastSyncedAt)}</span>
                </button>
                <button
                  type="button"
                  disabled={syncing || loading}
                  aria-label="Report bug"
                  onClick={() => setIntakeKind("bug")}
                >
                  Report bug
                </button>
                <button
                  type="button"
                  className="primary"
                  disabled={syncing || loading}
                  aria-label="Request feature"
                  onClick={() => setIntakeKind("feature")}
                >
                  Request feature
                </button>
                {!clientView ? (
                  <button
                    type="button"
                    className="ghost"
                    disabled={syncing || loading}
                    aria-label="Add chore"
                    onClick={() => setIntakeKind("chore")}
                  >
                    Chore
                  </button>
                ) : null}
                <button
                  type="button"
                  className="ghost"
                  disabled={syncing || loading}
                  aria-label="Digest"
                  onClick={() => setDigestOpen(true)}
                >
                  <Mail size={16} strokeWidth={1.5} />
                  <span>Digest</span>
                </button>
                {!clientView ? (
                  <button
                    type="button"
                    className="ghost"
                    disabled={syncing || loading}
                    aria-label="Support widget"
                    onClick={() => setSupportOpen(true)}
                  >
                    <LifeBuoy size={16} strokeWidth={1.5} />
                    <span>Support</span>
                  </button>
                ) : null}
              </>
            ) : null}
            {!clientView ? (
              <button
                type="button"
                className="ghost"
                disabled={syncing || loading}
                aria-label="Runtimes"
                onClick={() => {
                  setProvidersOpen(true);
                  void loadProviders();
                }}
              >
                <Cpu size={16} strokeWidth={1.5} />
                <span>Runtimes</span>
              </button>
            ) : null}
          </div>
        </div>
      </header>

      {demo ? (
        <div className="notice-bar" role="status">
          Demo mode uses simulated runners and sample issues. Changes stay on this server.
        </div>
      ) : null}

      {pageError ? (
        <div className="notice-bar error" role="alert">
          {pageError}{" "}
          <button type="button" onClick={() => void retry()}>
            Retry
          </button>
        </div>
      ) : null}

      {openCardId && selectedSlug && !loading && !openCardSnapshot ? (
        <div className="notice-bar error" role="alert">
          This card is unavailable in the selected product.{" "}
          <button type="button" onClick={() => setOpenCardId(null)}>Dismiss</button>
        </div>
      ) : null}

      {toast ? (
        <div className="notice-bar success" role="status">
          {toast}
        </div>
      ) : null}

      <main className="main">
        {loading || syncing ? (
          <p className="empty-page">{syncing ? "Syncing board…" : "Loading board…"}</p>
        ) : !selectedSlug && pageError ? null : !selectedSlug ? (
          <div className="empty-page">
            <p>No product is wrapped yet.</p>
            <button type="button" className="primary" onClick={() => setWrapOpen(true)}>
              Wrap new product
            </button>
          </div>
        ) : (
          <Columns
            cards={cards}
            clientView={clientView}
            currentColumn={openCardSnapshot?.column ?? null}
            errors={columnErrors}
            onOpen={(card) => setOpenCardId(card.id)}
            onMove={(card, column) => void moveCard(card, column)}
          />
        )}
      </main>

      {intakeKind && selectedSlug ? (
        <IntakeDrawer
          kind={intakeKind}
          clientView={clientView}
          demo={demo}
          productSlug={selectedSlug}
          boardId={selectedBoard}
          boards={boards}
          onClose={() => setIntakeKind(null)}
          onSaved={handleCardUpdated}
        />
      ) : null}

      {openCardId && openCardSnapshot ? (
        <CardDrawer
          key={openCardId}
          card={openCardSnapshot}
          clientView={clientView}
          demo={demo}
          checkoutExists={productDetail?.checkoutExists ?? false}
          workersEnabled={workersEnabled}
          requirePlanApproval={productDetail?.manifest.rules.requirePlanApproval ?? true}
          maxPlanSize={productDetail?.manifest.rules.maxPlanSize}
          providers={providers}
          onClose={() => setOpenCardId(null)}
          onCard={handleCardUpdated}
        />
      ) : null}

      {providersOpen && !clientView ? (
        <ProvidersDrawer
          productName={currentProduct?.name ?? null}
          defaultRoute={productDetail?.manifest.route ?? null}
          providers={providers}
          workersEnabled={workersEnabled}
          workers={workers}
          workersError={workersError}
          error={providersError}
          busy={providersBusy}
          onClose={() => setProvidersOpen(false)}
          onRefresh={() => void loadProviders()}
          onSaveRoute={selectedSlug ? saveRoute : undefined}
          onRevokeWorker={workersEnabled ? revokeWorker : undefined}
        />
      ) : null}

      {digestOpen && selectedSlug ? (
        <DigestDrawer productSlug={selectedSlug} onClose={() => setDigestOpen(false)} />
      ) : null}

      {supportOpen && !clientView && selectedSlug && productDetail ? (
        <SupportDrawer
          productSlug={selectedSlug}
          productName={productDetail.manifest.product.name}
          repo={productDetail.manifest.product.repo}
          support={productDetail.manifest.support}
          onClose={() => setSupportOpen(false)}
          onSaveSupport={saveSupport}
          onCardCaptured={handleCardUpdated}
        />
      ) : null}

      {wrapOpen ? (
        <WrapModal
          onClose={() => setWrapOpen(false)}
          onCreated={async (slug) => {
            setWrapOpen(false);
            await load(slug, "global", true);
            showToast(`Wrapped ${slug}.`);
          }}
        />
      ) : null}

      {boardModalOpen && selectedSlug ? (
        <BoardModal
          productSlug={selectedSlug}
          onClose={() => setBoardModalOpen(false)}
          onCreated={async (boardId) => {
            setBoardModalOpen(false);
            await load(selectedSlug, boardId);
            showToast("Feature board created.");
          }}
        />
      ) : null}
    </div>
  );
}
