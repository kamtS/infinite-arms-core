import { factoryFetch } from "./session";
import type {
  ApiErrorBody,
  BundleSuggestion,
  ArtifactName,
  BoardWithCounts,
  Card,
  CardDetailResponse,
  CardsResponse,
  CreateBoardRequest,
  CreateCardRequest,
  DigestPreviewResponse,
  DigestSendResponse,
  HealthResponse,
  ProductDetailResponse,
  ProductsResponse,
  ProvidersResponse,
  Run,
  RunDetailResponse,
  GrantSizeExceptionRequest,
  StartRunRequest,
  SubmitSupportTicketRequest,
  SubmitSupportTicketResponse,
  SupportSnippetsResponse,
  SyncResponse,
  UpdateBoardRequest,
  UpdateCardRequest,
  UpdateProductRouteRequest,
  UpdateProductRouteResponse,
  UpdateProductSupportRequest,
  UpdateProductSupportResponse,
  WorkersResponse,
  WrapProductRequest
} from "@infinite-arms/shared";

export class ApiError extends Error {
  readonly error: string;
  readonly code: string;
  readonly status: number;

  constructor(body: ApiErrorBody) {
    super(body.error);
    this.name = "ApiError";
    this.error = body.error;
    this.code = body.code;
    this.status = body.status;
  }
}

export function errorMessage(err: unknown): string {
  if (err instanceof ApiError) return err.error;
  if (err instanceof TypeError) return "The factory could not be reached.";
  if (err instanceof Error && err.message.trim()) return err.message;
  return "The factory could not be reached.";
}

export function newIdempotencyKey(): string {
  // randomUUID is unavailable on some private-network HTTP origins.
  if (crypto.randomUUID) return crypto.randomUUID();
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

interface RequestOptions {
  method?: string;
  json?: unknown;
  headers?: HeadersInit;
  accept?: string;
}

async function request(path: string, options: RequestOptions = {}): Promise<{ res: Response; parsed: unknown; text: string }> {
  const headers = new Headers(options.headers);
  if (!headers.has("Accept")) headers.set("Accept", options.accept ?? "application/json");
  let body: BodyInit | undefined;
  if (options.json !== undefined) {
    headers.set("Content-Type", "application/json");
    body = JSON.stringify(options.json);
  }
  const res = await factoryFetch(path, { method: options.method ?? "GET", headers, body });
  if (res.status === 204) return { res, parsed: null, text: "" };
  const text = await res.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      parsed = text;
    }
  }
  if (!res.ok) throw errorFrom(res.status, parsed, text);
  return { res, parsed, text };
}

function errorFrom(status: number, parsed: unknown, text: string): ApiError {
  if (isErrorBody(parsed)) return new ApiError(parsed);
  const sentence = text.trim();
  return new ApiError({
    error: sentence && !sentence.startsWith("<") ? sentence : "The request failed.",
    code: "http_error",
    status
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isErrorBody(value: unknown): value is ApiErrorBody {
  return isRecord(value) && typeof value.error === "string" && typeof value.code === "string" && typeof value.status === "number";
}

function isCard(value: unknown): value is Card {
  return isRecord(value) && typeof value.id === "string" && typeof value.title === "string" && typeof value.column === "string";
}

function asCard(value: unknown): Card {
  if (isCard(value)) return value;
  if (isRecord(value) && isCard(value.card)) return value.card;
  throw new ApiError({
    error: "The factory returned an unexpected card.",
    code: "bad_response",
    status: 500
  });
}

function isRun(value: unknown): value is Run {
  return isRecord(value) && typeof value.id === "string" && typeof value.status === "string" && typeof value.cardId === "string";
}

function asRun(value: unknown): Run {
  if (isRun(value)) return value;
  if (isRecord(value) && isRun(value.run)) return value.run;
  throw new ApiError({
    error: "The factory returned an unexpected run.",
    code: "bad_response",
    status: 500
  });
}

export interface SseMessage {
  id: string | null;
  event: string;
  data: string;
}

export interface EventSourceHandle {
  close(): void;
  getLastEventId(): string | null;
}

/**
 * EventSource-style SSE reader.
 * Uses fetch so a reconnect can send the Last-Event-ID header, which the
 * browser EventSource constructor cannot set on a fresh connection.
 */
export function openEventSource(
  url: string,
  options: {
    lastEventId?: string | null;
    onEvent: (message: SseMessage) => void;
    onError?: (error: unknown) => void;
  }
): EventSourceHandle {
  const ctrl = new AbortController();
  let lastId = options.lastEventId ?? null;
  let stopped = false;

  const stop = () => {
    stopped = true;
    ctrl.abort();
  };

  void (async () => {
    let failures = 0;
    while (!stopped) {
      try {
        const headers = new Headers({ Accept: "text/event-stream" });
        if (lastId) headers.set("Last-Event-ID", lastId);
        const res = await factoryFetch(url, { headers, signal: ctrl.signal });
        if (!res.ok || !res.body) {
          const text = await res.text().catch(() => "");
          let parsed: unknown = null;
          try {
            parsed = text ? (JSON.parse(text) as unknown) : null;
          } catch {
            parsed = text;
          }
          const err = errorFrom(res.status, parsed, text);
          if (stopped) return;
          if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
            options.onError?.(err);
            return;
          }
          throw err;
        }
        const sawDone = await readSse(res.body, ctrl.signal, (message) => {
          if (message.id && message.id !== lastId) {
            lastId = message.id;
            failures = 0;
          }
          options.onEvent(message);
          return message.event === "done";
        });
        if (sawDone || stopped) return;
        throw new Error("The run stream ended before completion.");
      } catch (err) {
        if (stopped || ctrl.signal.aborted || isAbort(err)) return;
        failures += 1;
        if (failures >= 8) {
          options.onError?.(err);
          return;
        }
      }
      try {
        await sleep(Math.min(1000 * Math.max(failures, 1), 5000), ctrl.signal);
      } catch {
        return;
      }
    }
  })();

  return { close: stop, getLastEventId: () => lastId };
}

async function readSse(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  onMessage: (message: SseMessage) => boolean
): Promise<boolean> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      if (signal.aborted) return false;
      const { value, done } = await reader.read();
      if (done || signal.aborted) return false;
      buffer += decoder.decode(value, { stream: true });
      const chunks = buffer.split(/\r?\n\r?\n/);
      buffer = chunks.pop() ?? "";
      for (const chunk of chunks) {
        const message = parseSseChunk(chunk);
        if (!message) continue;
        if (onMessage(message)) {
          await reader.cancel().catch(() => undefined);
          return true;
        }
        if (signal.aborted) return false;
      }
    }
  } finally {
    reader.releaseLock();
  }
}

function parseSseChunk(raw: string): SseMessage | null {
  let id: string | null = null;
  let event = "message";
  const data: string[] = [];
  let sawField = false;
  for (const line of raw.split(/\r?\n/)) {
    if (!line || line.startsWith(":")) continue;
    sawField = true;
    const splitAt = line.indexOf(":");
    const field = splitAt === -1 ? line : line.slice(0, splitAt);
    const value = splitAt === -1 ? "" : line.slice(splitAt + 1).replace(/^ /, "");
    if (field === "id") id = value;
    else if (field === "event") event = value || "message";
    else if (field === "data") data.push(value);
  }
  if (!sawField) return null;
  return { id, event, data: data.join("\n") };
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort);
  });
}

function isAbort(err: unknown): boolean {
  return err instanceof DOMException && err.name === "AbortError";
}

function slugPath(slug: string): string {
  return `/api/products/${encodeURIComponent(slug)}`;
}

export const api = {
  health(): Promise<HealthResponse> {
    return request("/api/health").then(({ parsed }) => parsed as HealthResponse);
  },

  products(): Promise<ProductsResponse> {
    return request("/api/products").then(({ parsed }) => parsed as ProductsResponse);
  },

  async wrapProduct(body: WrapProductRequest): Promise<{ slug: string }> {
    const { parsed } = await request("/api/products", { method: "POST", json: body });
    if (isRecord(parsed) && isRecord(parsed.manifest) && isRecord(parsed.manifest.product)) {
      const slug = parsed.manifest.product.slug;
      if (typeof slug === "string" && slug) return { slug };
    }
    if (isRecord(parsed) && typeof parsed.slug === "string" && parsed.slug) return { slug: parsed.slug };
    return { slug: body.slug };
  },

  product(slug: string): Promise<ProductDetailResponse> {
    return request(slugPath(slug)).then(({ parsed }) => parsed as ProductDetailResponse);
  },

  updateProductRoute(slug: string, body: UpdateProductRouteRequest): Promise<UpdateProductRouteResponse> {
    return request(`${slugPath(slug)}/route`, { method: "PATCH", json: body }).then(
      ({ parsed }) => parsed as UpdateProductRouteResponse
    );
  },

  boards(slug: string): Promise<{ boards: BoardWithCounts[] }> {
    return request(`${slugPath(slug)}/boards`).then(({ parsed }) => parsed as { boards: BoardWithCounts[] });
  },

  async createBoard(slug: string, body: CreateBoardRequest): Promise<{ id: string }> {
    const { parsed } = await request(`${slugPath(slug)}/boards`, { method: "POST", json: body });
    if (isRecord(parsed) && isRecord(parsed.board) && typeof parsed.board.id === "string") {
      return { id: parsed.board.id };
    }
    if (isRecord(parsed) && typeof parsed.id === "string") return { id: parsed.id };
    throw new ApiError({
      error: "The board was not created.",
      code: "bad_response",
      status: 500
    });
  },

  async updateBoard(slug: string, boardId: string, body: UpdateBoardRequest): Promise<BoardWithCounts> {
    const { parsed } = await request(`${slugPath(slug)}/boards/${encodeURIComponent(boardId)}`, {
      method: "PATCH",
      json: body
    });
    if (isRecord(parsed) && isRecord(parsed.board)) return parsed.board as unknown as BoardWithCounts;
    return parsed as BoardWithCounts;
  },

  deleteBoard(slug: string, boardId: string): Promise<void> {
    return request(`${slugPath(slug)}/boards/${encodeURIComponent(boardId)}`, { method: "DELETE" }).then(() => undefined);
  },

  cards(slug: string, boardId?: string): Promise<CardsResponse> {
    const query = boardId ? `?board=${encodeURIComponent(boardId)}` : "";
    return request(`${slugPath(slug)}/cards${query}`).then(({ parsed }) => parsed as CardsResponse);
  },

  createCard(slug: string, body: CreateCardRequest, idempotencyKey = newIdempotencyKey()): Promise<Card> {
    return request(`${slugPath(slug)}/cards`, {
      method: "POST",
      json: body,
      headers: { "Idempotency-Key": idempotencyKey }
    }).then(({ parsed }) => asCard(parsed));
  },

  card(cardId: string): Promise<CardDetailResponse> {
    return request(`/api/cards/${encodeURIComponent(cardId)}`).then(({ parsed }) => parsed as CardDetailResponse);
  },

  updateCard(cardId: string, body: UpdateCardRequest): Promise<Card> {
    return request(`/api/cards/${encodeURIComponent(cardId)}`, { method: "PATCH", json: body }).then(({ parsed }) =>
      asCard(parsed)
    );
  },

  publishCard(cardId: string, idempotencyKey = newIdempotencyKey()): Promise<Card> {
    return request(`/api/cards/${encodeURIComponent(cardId)}/publish`, {
      method: "POST",
      headers: { "Idempotency-Key": idempotencyKey }
    }).then(({ parsed }) => asCard(parsed));
  },

  splitCard(cardId: string): Promise<Card[]> {
    return request(`/api/cards/${encodeURIComponent(cardId)}/split`, { method: "POST", json: {} }).then(({ parsed }) =>
      ((parsed as { cards: unknown[] }).cards ?? []).map(asCard)
    );
  },

  grantSizeException(cardId: string, body: GrantSizeExceptionRequest): Promise<Card> {
    return request(`/api/cards/${encodeURIComponent(cardId)}/size-exception`, { method: "POST", json: body }).then(
      ({ parsed }) => asCard((parsed as { card: unknown }).card)
    );
  },

  withdrawSizeException(cardId: string): Promise<Card> {
    return request(`/api/cards/${encodeURIComponent(cardId)}/size-exception`, { method: "DELETE" }).then(
      ({ parsed }) => asCard((parsed as { card: unknown }).card)
    );
  },

  startRun(cardId: string, body: StartRunRequest = {}): Promise<Run> {
    return request(`/api/cards/${encodeURIComponent(cardId)}/runs`, { method: "POST", json: body }).then(({ parsed }) =>
      asRun(parsed)
    );
  },

  run(runId: string): Promise<RunDetailResponse> {
    return request(`/api/runs/${encodeURIComponent(runId)}`).then(({ parsed }) => parsed as RunDetailResponse);
  },

  artifact(runId: string, name: ArtifactName): Promise<string> {
    return request(`/api/runs/${encodeURIComponent(runId)}/artifacts/${name}`, {
      accept: "text/plain, text/markdown, */*"
    }).then(({ text }) => text);
  },

  bundleSuggestions(cardId: string): Promise<{ suggestions: BundleSuggestion[]; truncated?: boolean }> {
    return request(`/api/cards/${encodeURIComponent(cardId)}/bundle-suggestions`).then(
      ({ parsed }) => parsed as { suggestions: BundleSuggestion[]; truncated?: boolean }
    );
  },

  cancelRun(runId: string): Promise<Run> {
    return request(`/api/runs/${encodeURIComponent(runId)}/cancel`, { method: "POST" }).then(({ parsed }) => asRun(parsed));
  },

  providers(): Promise<ProvidersResponse> {
    return request("/api/providers").then(({ parsed }) => parsed as ProvidersResponse);
  },

  workers(): Promise<WorkersResponse> {
    return request("/api/workers").then(({ parsed }) => parsed as WorkersResponse);
  },

  revokeWorker(workerId: string): Promise<void> {
    return request(`/api/workers/${encodeURIComponent(workerId)}/revoke`, {
      method: "POST",
      json: {}
    }).then(() => undefined);
  },

  sync(slug: string): Promise<SyncResponse> {
    return request(`${slugPath(slug)}/sync`, { method: "POST" }).then(({ parsed }) => parsed as SyncResponse);
  },

  digestPreview(slug: string, cadence: "daily" | "weekly"): Promise<DigestPreviewResponse> {
    return request(`${slugPath(slug)}/digest/preview?cadence=${cadence}`).then(
      ({ parsed }) => parsed as DigestPreviewResponse
    );
  },

  digestSend(slug: string, cadence: "daily" | "weekly"): Promise<DigestSendResponse> {
    return request(`${slugPath(slug)}/digest/send`, { method: "POST", json: { cadence } }).then(
      ({ parsed }) => parsed as DigestSendResponse
    );
  },

  updateProductSupport(slug: string, body: UpdateProductSupportRequest): Promise<UpdateProductSupportResponse> {
    return request(`${slugPath(slug)}/support`, { method: "PATCH", json: body }).then(
      ({ parsed }) => parsed as UpdateProductSupportResponse
    );
  },

  supportSnippets(slug: string): Promise<SupportSnippetsResponse> {
    return request(`${slugPath(slug)}/support/snippets`).then(
      ({ parsed }) => parsed as SupportSnippetsResponse
    );
  },

  submitSupportTicket(
    slug: string,
    body: SubmitSupportTicketRequest,
    idempotencyKey = newIdempotencyKey()
  ): Promise<SubmitSupportTicketResponse> {
    return request(`${slugPath(slug)}/support/tickets`, {
      method: "POST",
      json: body,
      headers: { "Idempotency-Key": idempotencyKey }
    }).then(({ parsed }) => parsed as SubmitSupportTicketResponse);
  }
};
