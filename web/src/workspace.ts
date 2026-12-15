import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { cardMatchesBoard, isActiveRunStatus } from "@infinite-arms/shared";
import type {
  BoardDef, BoardWithCounts, Card, ColumnId, ProductDetailResponse, ProductSummary, RouteConfig, SupportConfig
} from "@infinite-arms/shared";
import { api, errorMessage } from "./api";

interface Workspace {
  detail: ProductDetailResponse;
  cards: Card[];
}

// The API returns the global card list in creation order. Derive board counts
// and membership from that same snapshot, including after a local edit.
export function boardView(boards: BoardDef[], cards: Card[], preferred: string) {
  const selectedBoard = boards.some((board) => board.id === preferred) ? preferred : "global";
  const visible: Card[] = [];
  const counted = boards.map((board): BoardWithCounts => {
    const counts = { intake: 0, ready: 0, building: 0, in_review: 0, done: 0 };
    let total = 0;
    for (const card of cards) {
      if (!cardMatchesBoard(card, board)) continue;
      if (board.id === selectedBoard) visible.push(card);
      counts[card.column]++;
      total++;
    }
    return { ...board, total, counts };
  });
  return { boards: counted, cards: visible, selectedBoard };
}

export function updateWorkspace(workspace: Workspace | null, card: Card, expected?: Card) {
  if (!workspace || card.productSlug !== workspace.detail.manifest.product.slug) return workspace;
  const current = workspace.cards.find((item) => item.id === card.id);
  // Roll back only the optimistic edit still on screen. Other moves may have
  // succeeded or the product may have been reloaded while the write was pending.
  if (expected && current !== expected) return workspace;
  if (current && current.updatedAt > card.updatedAt) return workspace;
  const cards = current ? workspace.cards.map((item) => item === current ? card : item) : [card, ...workspace.cards];
  return { ...workspace, cards };
}

export function useWorkspace(
  initial: { product: string | null; board: string },
  openCardId: string | null,
  showToast: (text: string) => void
) {
  const [mode, setMode] = useState<"live" | "demo">("live");
  const [products, setProducts] = useState<ProductSummary[]>([]);
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [board, setBoard] = useState(initial.board);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [pageError, setPageError] = useState<string | null>(null);
  const [columnErrors, setColumnErrors] = useState<Partial<Record<ColumnId, string>>>({});
  const request = useRef(0);
  const moves = useRef(new Set<string>());
  const lastLoad = useRef(initial);

  const productDetail = workspace?.detail ?? null;
  const selectedSlug = productDetail?.manifest.product.slug ?? null;
  const view = useMemo(
    () => boardView(productDetail?.manifest.boards ?? [], workspace?.cards ?? [], board),
    [productDetail, workspace, board]
  );

  const load = useCallback(async (product: string | null, preferred: string, refreshProducts = false) => {
    const id = ++request.current;
    lastLoad.current = { product, board: preferred };
    setLoading(true);
    setPageError(null);
    setColumnErrors({});
    try {
      let slug = product;
      if (refreshProducts) {
        const [health, list] = await Promise.all([api.health(), api.products()]);
        if (id !== request.current) return;
        setMode(health.mode);
        setProducts(list.products);
        if (!list.products.some((item) => item.slug === slug)) slug = list.products[0]?.slug ?? null;
      }
      if (!slug) {
        setWorkspace(null);
        return;
      }
      const [detail, { cards }] = await Promise.all([api.product(slug), api.cards(slug)]);
      if (id !== request.current) return;
      setWorkspace({ detail, cards });
      setBoard(preferred);
      return true;
    } catch (err) {
      if (id === request.current) setPageError(errorMessage(err));
    } finally {
      if (id === request.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(initial.product, initial.board, true);
    return () => { request.current++; };
  }, [initial.product, initial.board, load]);

  // Closing the drawer disconnects its live stream, but an in-flight card
  // still needs to progress to its terminal state on the board.
  useEffect(() => {
    if (loading || syncing || !workspace) return;
    const active = workspace.cards.filter((item) =>
      item.id !== openCardId && item.latestRunStatus && isActiveRunStatus(item.latestRunStatus)
    );
    if (!active.length) return;
    let cancelled = false;
    const timer = window.setInterval(() => {
      for (const card of active) {
        if (moves.current.has(card.id)) continue;
        void api.card(card.id).then(({ card: updated }) => {
          if (cancelled || updated.updatedAt === card.updatedAt) return;
          setWorkspace((current) => updateWorkspace(current, updated, card));
        }).catch(() => { /* Retry on the next tick. */ });
      }
    }, 10_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [workspace, openCardId, loading, syncing]);

  async function syncProduct() {
    if (!selectedSlug || syncing) return;
    const id = request.current;
    setSyncing(true);
    setPageError(null);
    try {
      const res = await api.sync(selectedSlug);
      if (id !== request.current) return;
      const refreshed = await load(selectedSlug, view.selectedBoard);
      if (!refreshed) return;
      showToast(`Synced ${res.totalOpenIssues} open item${res.totalOpenIssues === 1 ? "" : "s"} (${res.imported} new, ${res.updated} updated).`);
    } catch (err) {
      if (id === request.current) setPageError(errorMessage(err));
    } finally {
      setSyncing(false);
    }
  }

  function handleCardUpdated(updated: Card) {
    setWorkspace((current) => updateWorkspace(current, updated));
  }

  async function moveCard(card: Card, column: ColumnId) {
    if (card.column === column || moves.current.has(card.id)) return;
    const id = request.current;
    const optimistic = { ...card, column };
    moves.current.add(card.id);
    setColumnErrors((current) => ({ ...current, [column]: undefined, [card.column]: undefined }));
    handleCardUpdated(optimistic);
    try {
      handleCardUpdated(await api.updateCard(card.id, { column }));
    } catch (err) {
      setWorkspace((current) => updateWorkspace(current, card, optimistic));
      if (id === request.current) setColumnErrors((current) => ({ ...current, [column]: errorMessage(err) }));
    } finally {
      moves.current.delete(card.id);
    }
  }

  async function saveRoute(route: RouteConfig, applyToIdleCards: boolean) {
    if (!selectedSlug) return;
    const res = await api.updateProductRoute(selectedSlug, { route, applyToIdleCards });
    setWorkspace((current) => {
      if (current?.detail.manifest.product.slug !== selectedSlug) return current;
      return { ...current, detail: { ...current.detail, manifest: res.manifest } };
    });
    if (applyToIdleCards) await load(selectedSlug, view.selectedBoard);
    const note = applyToIdleCards
      ? ` (${res.updatedCards} updated, ${res.skippedActiveCards} active skipped)`
      : "";
    showToast(`Saved default route for ${res.manifest.product.name}${note}.`);
  }

  async function saveSupport(support: SupportConfig) {
    if (!selectedSlug) return;
    const res = await api.updateProductSupport(selectedSlug, { support });
    setWorkspace((current) => {
      if (current?.detail.manifest.product.slug !== selectedSlug) return current;
      return { ...current, detail: { ...current.detail, manifest: res.manifest } };
    });
    showToast(`Saved support settings for ${res.manifest.product.name}.`);
  }

  return {
    ...view, products, selectedSlug, productDetail, allCards: workspace?.cards ?? [],
    loading, syncing, pageError, columnErrors, demo: mode === "demo",
    load, syncProduct, moveCard, handleCardUpdated, saveRoute, saveSupport,
    retry: () => load(lastLoad.current.product, lastLoad.current.board, true),
    selectBoard(id: string) {
      setColumnErrors({});
      setBoard(id);
    }
  };
}
