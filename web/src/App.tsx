import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { RefreshCw, Sun, Moon, Eye, EyeOff, Plus, Mail, Cpu } from "lucide-react";
import type {
  BoardWithCounts,
  Card,
  CardKind,
  ColumnId,
  ProductDetailResponse,
  ProductSummary,
  ProviderHealth,
  RouteConfig
} from "@infinite-arms/shared";
import { api, errorMessage } from "./api";
import { BoardModal } from "./board-modal";
import { CardDrawer } from "./card-drawer";
import { Columns } from "./columns";
import { boardAdapterLabel, policyLabel, syncedLabel } from "./copy";
import { DigestDrawer } from "./digest-drawer";
import { IntakeDrawer } from "./intake";
import { ProvidersDrawer } from "./providers-drawer";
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

function writeUrl(next: { product: string | null; board: string; card: string | null }): void {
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
  const [mode, setMode] = useState<"demo" | "live">("live");

  const [products, setProducts] = useState<ProductSummary[]>([]);
  const [selectedSlug, setSelectedSlug] = useState<string | null>(initial.product);
  const [productDetail, setProductDetail] = useState<ProductDetailResponse | null>(null);
  const [boards, setBoards] = useState<BoardWithCounts[]>([]);
  const [selectedBoard, setSelectedBoard] = useState<string>(initial.board);
  const [cards, setCards] = useState<Card[]>([]);
  const [providers, setProviders] = useState<ProviderHealth[]>([]);

  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [providersBusy, setProvidersBusy] = useState(false);
  const [providersError, setProvidersError] = useState<string | null>(null);
  const [pageError, setPageError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [columnErrors, setColumnErrors] = useState<Partial<Record<ColumnId, string>>>({});

  const [openCardId, setOpenCardId] = useState<string | null>(initial.card);
  const [intakeKind, setIntakeKind] = useState<CardKind | null>(null);
  const [digestOpen, setDigestOpen] = useState(false);
  const [providersOpen, setProvidersOpen] = useState(false);
  const [wrapOpen, setWrapOpen] = useState(false);
  const [boardModalOpen, setBoardModalOpen] = useState(false);

  const toastTimer = useRef<number | null>(null);

  const showToast = useCallback((message: string) => {
    setToast(message);
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 4500);
  }, []);

  useEffect(() => {
    applyTheme(theme);
  }, [theme]);

  useEffect(() => {
    applyClientView(clientView);
    if (clientView) {
      setProvidersOpen(false);
    }
  }, [clientView]);

  useEffect(() => {
    writeUrl({ product: selectedSlug, board: selectedBoard, card: openCardId });
  }, [selectedSlug, selectedBoard, openCardId]);

  const loadProviders = useCallback(async () => {
    setProvidersBusy(true);
    setProvidersError(null);
    try {
      const res = await api.providers();
      setProviders(res.providers);
    } catch (err) {
      setProvidersError(errorMessage(err));
    } finally {
      setProvidersBusy(false);
    }
  }, []);

  const loadProductWorkspace = useCallback(
    async (slug: string, preferredBoard: string) => {
      const [detailRes, boardsRes] = await Promise.all([api.product(slug), api.boards(slug)]);
      const nextBoard = boardsRes.boards.some((b) => b.id === preferredBoard)
        ? preferredBoard
        : "global";
      const cardsRes = await api.cards(slug, nextBoard);
      setProductDetail(detailRes);
      setBoards(boardsRes.boards);
      setSelectedBoard(nextBoard);
      setCards(cardsRes.cards);
      setColumnErrors({});
    },
    []
  );

  const refreshAll = useCallback(
    async (preferredSlug?: string | null, preferredBoard?: string) => {
      setLoading(true);
      setPageError(null);
      try {
        const [healthRes, productsRes] = await Promise.all([api.health(), api.products()]);
        setMode(healthRes.mode);
        setProducts(productsRes.products);
        const slugToUse =
          (preferredSlug && productsRes.products.some((p) => p.slug === preferredSlug)
            ? preferredSlug
            : null) ??
          productsRes.products[0]?.slug ??
          null;
        setSelectedSlug(slugToUse);
        if (slugToUse) {
          await loadProductWorkspace(slugToUse, preferredBoard ?? selectedBoard);
        } else {
          setProductDetail(null);
          setBoards([]);
          setCards([]);
        }
      } catch (err) {
        setPageError(errorMessage(err));
      } finally {
        setLoading(false);
      }
    },
    [loadProductWorkspace, selectedBoard]
  );

  useEffect(() => {
    void refreshAll(initial.product, initial.board);
    void loadProviders();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const currentProduct = useMemo(
    () => products.find((p) => p.slug === selectedSlug) ?? null,
    [products, selectedSlug]
  );

  const openCardSnapshot = useMemo(
    () => (openCardId ? cards.find((c) => c.id === openCardId) ?? null : null),
    [cards, openCardId]
  );

  async function selectProduct(slug: string) {
    if (slug === "__wrap__") {
      setWrapOpen(true);
      return;
    }
    setSelectedSlug(slug);
    setOpenCardId(null);
    setLoading(true);
    setPageError(null);
    try {
      await loadProductWorkspace(slug, selectedBoard);
    } catch (err) {
      setPageError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }

  async function selectBoard(boardId: string) {
    if (!selectedSlug) return;
    setSelectedBoard(boardId);
    setColumnErrors({});
    try {
      const cardsRes = await api.cards(selectedSlug, boardId);
      setCards(cardsRes.cards);
    } catch (err) {
      setPageError(errorMessage(err));
    }
  }

  async function syncProduct() {
    if (!selectedSlug || syncing) return;
    setSyncing(true);
    setPageError(null);
    try {
      const res = await api.sync(selectedSlug);
      await loadProductWorkspace(selectedSlug, selectedBoard);
      const productsRes = await api.products();
      setProducts(productsRes.products);
      showToast(
        `Synced ${res.totalOpenIssues} open issue${res.totalOpenIssues === 1 ? "" : "s"} (${res.imported} new, ${res.updated} updated).`
      );
    } catch (err) {
      setPageError(errorMessage(err));
    } finally {
      setSyncing(false);
    }
  }

  async function moveCard(card: Card, column: ColumnId) {
    if (card.column === column || !selectedSlug) return;
    const previous = cards;
    setColumnErrors((prev) => ({ ...prev, [column]: undefined, [card.column]: undefined }));
    setCards((prev) => prev.map((c) => (c.id === card.id ? { ...c, column } : c)));
    try {
      const updated = await api.updateCard(card.id, { column });
      setCards((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
      const boardsRes = await api.boards(selectedSlug);
      setBoards(boardsRes.boards);
    } catch (err) {
      setCards(previous);
      setColumnErrors((prev) => ({ ...prev, [column]: errorMessage(err) }));
    }
  }

  function handleCardUpdated(updated: Card) {
    setCards((prev) => {
      const exists = prev.some((c) => c.id === updated.id);
      if (exists) return prev.map((c) => (c.id === updated.id ? updated : c));
      return [updated, ...prev];
    });
    if (selectedSlug) {
      void api.boards(selectedSlug).then((res) => setBoards(res.boards)).catch(() => undefined);
    }
  }

  const demo = mode === "demo";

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
                  onChange={(event) => void selectProduct(event.target.value)}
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
                onClick={() => void selectBoard(b.id)}
              >
                <span>{b.name}</span>
                <span className="count">{b.total}</span>
              </button>
            ))}
            {!clientView && selectedSlug ? (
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
            {selectedSlug ? (
              <>
                <button
                  type="button"
                  className="ghost"
                  aria-label="Sync GitHub"
                  disabled={syncing}
                  onClick={() => void syncProduct()}
                  title={syncedLabel(productDetail?.lastSyncedAt)}
                >
                  <RefreshCw size={16} strokeWidth={1.5} className={syncing ? "spin" : ""} />
                  <span>{syncing ? "Syncing…" : syncedLabel(productDetail?.lastSyncedAt)}</span>
                </button>
                <button
                  type="button"
                  aria-label="Report bug"
                  onClick={() => setIntakeKind("bug")}
                >
                  Report bug
                </button>
                <button
                  type="button"
                  className="primary"
                  aria-label="Request feature"
                  onClick={() => setIntakeKind("feature")}
                >
                  Request feature
                </button>
                {!clientView ? (
                  <button
                    type="button"
                    className="ghost"
                    aria-label="Add chore"
                    onClick={() => setIntakeKind("chore")}
                  >
                    Chore
                  </button>
                ) : null}
                <button
                  type="button"
                  className="ghost"
                  aria-label="Digest"
                  onClick={() => setDigestOpen(true)}
                >
                  <Mail size={16} strokeWidth={1.5} />
                  <span>Digest</span>
                </button>
              </>
            ) : null}
            {!clientView ? (
              <button
                type="button"
                className="ghost"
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
          Demo mode is active — simulated runners and in-memory GitHub issues; no repo or remote changes are made.
        </div>
      ) : null}

      {pageError ? (
        <div className="notice-bar error" role="alert">
          {pageError}
        </div>
      ) : null}

      {toast ? (
        <div className="notice-bar success" role="status">
          {toast}
        </div>
      ) : null}

      <main className="main">
        {loading && cards.length === 0 ? (
          <p className="empty-page">Loading board…</p>
        ) : !selectedSlug ? (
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

      {openCardId ? (
        <CardDrawer
          cardId={openCardId}
          snapshot={openCardSnapshot}
          clientView={clientView}
          demo={demo}
          checkoutExists={productDetail?.checkoutExists ?? false}
          requirePlanApproval={productDetail?.manifest.rules.requirePlanApproval ?? true}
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
          error={providersError}
          busy={providersBusy}
          onClose={() => setProvidersOpen(false)}
          onRefresh={() => void loadProviders()}
          onSaveRoute={
            selectedSlug
              ? async (route: RouteConfig, applyToIdleCards: boolean) => {
                  const res = await api.updateProductRoute(selectedSlug, { route, applyToIdleCards });
                  setProductDetail((prev) => (prev ? { ...prev, manifest: res.manifest } : prev));
                  if (applyToIdleCards) {
                    const cardsRes = await api.cards(selectedSlug, selectedBoard);
                    setCards(cardsRes.cards);
                  }
                  const cardNote =
                    applyToIdleCards && res.updatedCards > 0
                      ? ` (${res.updatedCards} card${res.updatedCards === 1 ? "" : "s"} updated${res.skippedActiveCards ? `, ${res.skippedActiveCards} active skipped` : ""})`
                      : "";
                  showToast(`Saved default route for ${currentProduct?.name ?? selectedSlug}${cardNote}.`);
                }
              : undefined
          }
        />
      ) : null}

      {digestOpen && selectedSlug ? (
        <DigestDrawer productSlug={selectedSlug} onClose={() => setDigestOpen(false)} />
      ) : null}

      {wrapOpen ? (
        <WrapModal
          onClose={() => setWrapOpen(false)}
          onCreated={async (slug) => {
            setWrapOpen(false);
            await refreshAll(slug, "global");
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
            await loadProductWorkspace(selectedSlug, boardId);
            showToast("Feature board created.");
          }}
        />
      ) : null}
    </div>
  );
}
