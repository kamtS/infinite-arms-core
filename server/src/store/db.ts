import { randomUUID, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import type { SQLInputValue, SQLOutputValue } from "node:sqlite";
import { ACTIVE_RUN_STATUSES, cardMatchesBoard, planInputsChanged, type BoardDef, type BoardWithCounts, type Card, type FactoryManifest, type RouteConfig, type RouteRole, type Run, type RunLeaseState, type WorkerActiveRunSummary, type WorkerStatus, type WorkerSummary } from "@infinite-arms/shared";
import type { ActivityRecord, FactoryStore, OutboxRecord, RunEventRecord, RunLease, WorkerRecord } from "../contracts.js";
import { cleanEventData } from "./redact.js";
import { activeStatusesSql, bindPlanMigration, bundleCardMigration, schema, sizeExceptionMigration, supportMetadataMigration, workerApprovedPlanMigration, workerCancelMigration, workerLeaseMigration, workerPublishMigration, workerReportMigration } from "./schema.js";

// Vite 5 strips the node: prefix from built-ins that require it.
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

type Row = Record<string, SQLOutputValue>;
type SqliteStore = FactoryStore & {
  recordLabelCreate(productSlug: string, label: string): void;
};

const now = () => new Date().toISOString();
const productSelect = `SELECT p.manifest_json, s.updated_after
  FROM products p LEFT JOIN sync_state s ON s.product_slug = p.slug`;

function boardFromRow(row: Row): BoardDef {
  return {
    id: row.id as string, name: row.name as string,
    ...(row.builtin ? { builtin: true } : {}),
    filter: JSON.parse(row.filter_json as string), verify: JSON.parse(row.verify_json as string)
  };
}

function cardFromRow(row: Row): Card {
  return {
    id: row.id as string, productSlug: row.product_slug as string, boardId: row.board_id as string,
    column: row.column as Card["column"], priority: row.priority as Card["priority"],
    kind: row.kind as Card["kind"], title: row.title as string, body: row.body as string,
    paths: JSON.parse(row.paths_json as string),
    issue: row.issue_json === null ? null : JSON.parse(row.issue_json as string),
    route: JSON.parse(row.route_json as string), planApproval: row.plan_approval as Card["planApproval"],
    planRunId: row.plan_run_id as Card["planRunId"],
    bundleCardId: row.bundle_card_id as Card["bundleCardId"],
    sizeException: row.size_exception_json == null ? null : JSON.parse(row.size_exception_json as string),
    prUrl: row.pr_url as Card["prUrl"], labelSync: row.label_sync as Card["labelSync"],
    latestRunStatus: row.latest_run_status as Card["latestRunStatus"],
    latestVerdict: row.latest_verdict as Card["latestVerdict"], latestError: row.latest_error as Card["latestError"],
    support: row.support_json == null ? null : JSON.parse(row.support_json as string),
    createdAt: row.created_at as string, updatedAt: row.updated_at as string
  };
}

const activeStatuses = new Set<string>(ACTIVE_RUN_STATUSES);

function runFromRow(row: Row): Run {
  return {
    id: row.id as string, cardId: row.card_id as string, productSlug: row.product_slug as string,
    mode: row.mode as Run["mode"], dryRun: Boolean(row.dry_run),
    ...(row.publish_pr ? { publishPr: true } : {}),
    ...(row.branch_pushed ? { branchPushed: true } : {}),
    status: row.status as Run["status"],
    route: JSON.parse(row.route_json as string), branch: row.branch as string, worktree: row.worktree as string,
    planDigest: row.plan_digest as Run["planDigest"],
    baseSha: row.base_sha as string, headSha: row.head_sha as Run["headSha"], prUrl: row.pr_url as Run["prUrl"],
    verdict: row.verdict as Run["verdict"], error: row.error as Run["error"], startedAt: row.started_at as Run["startedAt"],
    finishedAt: row.finished_at as Run["finishedAt"], createdAt: row.created_at as string
  };
}

function eventFromRow(row: Row): RunEventRecord {
  return {
    runId: row.run_id as string, seq: row.seq as number, event: row.event as RunEventRecord["event"],
    data: JSON.parse(row.data_json as string), createdAt: row.created_at as string
  };
}

const CANCEL_GRACE_SECONDS = 30;
/** Workers without a heartbeat within this window (2x the contract's 60s idle heartbeat and above the 90s lease) are reported as stale. */
export const WORKER_STALE_SECONDS = 120;

function heartbeatAgeSeconds(iso: string | null, nowMs: number): number | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return null;
  return Math.max(0, Math.floor((nowMs - parsed) / 1000));
}

function workerMaxConcurrentRuns(capabilities: Record<string, unknown>): number {
  const raw = (capabilities.capacity as { maxConcurrentRuns?: unknown } | undefined)?.maxConcurrentRuns;
  return typeof raw === "number" && Number.isInteger(raw) && raw > 0 ? raw : 0;
}

function workerStatusFromRecord(
  worker: WorkerRecord,
  nowMs: number,
  staleSeconds: number
): { status: WorkerStatus; lastHeartbeatAgeSeconds: number | null } {
  const age = heartbeatAgeSeconds(worker.lastHeartbeatAt, nowMs);
  if (worker.revokedAt !== null) return { status: "revoked", lastHeartbeatAgeSeconds: age };
  if (age !== null && age <= staleSeconds) return { status: "online", lastHeartbeatAgeSeconds: age };
  return { status: "stale", lastHeartbeatAgeSeconds: age };
}

function workerFromRow(row: Row): WorkerRecord {
  return {
    id: row.id as string, name: row.name as string,
    capabilities: JSON.parse(row.capabilities_json as string),
    enrolledAt: row.enrolled_at as string,
    lastHeartbeatAt: row.last_heartbeat_at as string | null,
    revokedAt: row.revoked_at as string | null
  };
}

function requiredRoles(mode: Run["mode"]): RouteRole[] {
  if (mode === "plan") return ["planner"];
  if (mode === "build") return ["builder", "reviewer"];
  return ["planner", "builder", "reviewer"];
}

function workerSupportsRun(
  capabilities: Record<string, unknown>,
  productSlug: string,
  mode: Run["mode"],
  route: RouteConfig
): boolean {
  const products = Array.isArray(capabilities.products) ? capabilities.products : [];
  const hasCheckout = products.some(
    (p) => Boolean(p) && typeof p === "object" && (p as { slug?: unknown }).slug === productSlug &&
      (p as { checkoutPresent?: unknown }).checkoutPresent === true
  );
  if (!hasCheckout) return false;

  const roles = new Set(
    (Array.isArray(capabilities.roles) ? capabilities.roles : []).filter((r): r is string => typeof r === "string")
  );
  const providers = (Array.isArray(capabilities.providers) ? capabilities.providers : []).filter(
    (p): p is { provider: string; ready: boolean; models?: unknown } =>
      Boolean(p) && typeof p === "object" && typeof (p as { provider?: unknown }).provider === "string" &&
      (p as { ready?: unknown }).ready === true
  );

  for (const role of requiredRoles(mode)) {
    if (!roles.has(role)) return false;
    const slot = route[role];
    if (!slot || typeof slot.provider !== "string") return false;
    const match = providers.some((p) => {
      if (p.provider !== slot.provider) return false;
      if (!slot.model) return true;
      if (p.models === undefined) return true;
      return Array.isArray(p.models) && p.models.includes(slot.model);
    });
    if (!match) return false;
  }
  return true;
}

function productFromRow(row: Row): { manifest: FactoryManifest; lastSyncedAt: string | null } {
  return { manifest: JSON.parse(row.manifest_json as string), lastSyncedAt: row.updated_after as string | null };
}

export function createStore(filename = "data/factory.sqlite", workerQueueTimeoutMs = 0): SqliteStore {
  if (filename !== ":memory:") mkdirSync(dirname(filename), { recursive: true });
  const db = new DatabaseSync(filename);
  db.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000");
  if (filename !== ":memory:") db.exec("PRAGMA journal_mode = WAL");
  let inTransaction = false;
  transaction(() => {
    const version = Number(db.prepare("PRAGMA user_version").get()?.user_version);
    if (version > 11) throw new Error("This database requires a newer version of Infinite Arms.");
    db.exec(schema);
    if (version < 2) db.exec(bindPlanMigration);
    if (version < 3) {
      const cols = db.prepare("PRAGMA table_info(cards)").all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === "support_json")) {
        db.exec(supportMetadataMigration);
      } else {
        db.exec("PRAGMA user_version = 3;");
      }
    }
    if (version < 4) db.exec(bundleCardMigration);
    if (version < 5) db.exec("PRAGMA user_version = 5;");
    if (version < 6) {
      const cols = db.prepare("PRAGMA table_info(runs)").all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === "remote")) db.exec(workerLeaseMigration);
      else db.exec("PRAGMA user_version = 6;");
    }
    if (version < 7) {
      const cols = db.prepare("PRAGMA table_info(runs)").all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === "progress_seq")) db.exec(workerReportMigration);
      else db.exec("PRAGMA user_version = 7;");
    }
    if (version < 8) {
      const cols = db.prepare("PRAGMA table_info(runs)").all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === "cancel_requested_at")) db.exec(workerCancelMigration);
      else db.exec("PRAGMA user_version = 8;");
    }
    if (version < 9) {
      const cols = db.prepare("PRAGMA table_info(cards)").all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === "size_exception_json")) db.exec(sizeExceptionMigration);
      else db.exec("PRAGMA user_version = 9;");
    }
    if (version < 10) {
      const cols = db.prepare("PRAGMA table_info(runs)").all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === "approved_plan_run_id")) db.exec(workerApprovedPlanMigration);
      else db.exec("PRAGMA user_version = 10;");
    }
    if (version < 11) {
      const cols = db.prepare("PRAGMA table_info(runs)").all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === "publish_pr")) db.exec(workerPublishMigration);
      else db.exec("PRAGMA user_version = 11;");
    }
  });

  function transaction<T>(write: () => T): T {
    // Synchronous store operations join the caller's transaction.
    if (inTransaction) return write();
    db.exec("BEGIN IMMEDIATE");
    inTransaction = true;
    try {
      const result = write();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    } finally {
      inTransaction = false;
    }
  }

  function getBoard(slug: string, id: string): BoardDef | null {
    const row = db.prepare("SELECT * FROM boards WHERE product_slug = ? AND id = ?").get(slug, id);
    return row ? boardFromRow(row) : null;
  }

  function putBoard(slug: string, board: BoardDef): void {
    db.prepare(`INSERT INTO boards (product_slug, id, name, builtin, filter_json, verify_json)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(product_slug, id) DO UPDATE SET name = excluded.name,
      builtin = excluded.builtin, filter_json = excluded.filter_json, verify_json = excluded.verify_json`).run(
      slug, board.id, board.name, Number(!!board.builtin), JSON.stringify(board.filter), JSON.stringify(board.verify)
    );
  }

  function removeBoard(slug: string, id: string): void {
    db.prepare("UPDATE cards SET board_id = 'global', plan_approval = 'none', plan_run_id = NULL, updated_at = ? WHERE product_slug = ? AND board_id = ?")
      .run(now(), slug, id);
    db.prepare("DELETE FROM boards WHERE product_slug = ? AND id = ?").run(slug, id);
  }

  function writeManifest(manifest: FactoryManifest): void {
    db.prepare(`INSERT INTO products (slug, manifest_json, loaded_at) VALUES (?, ?, ?)
      ON CONFLICT(slug) DO UPDATE SET manifest_json = excluded.manifest_json, loaded_at = excluded.loaded_at`)
      .run(manifest.product.slug, JSON.stringify(manifest), now());
  }

  function getProduct(slug: string) {
    const row = db.prepare(`${productSelect} WHERE p.slug = ?`).get(slug);
    return row ? productFromRow(row) : null;
  }

  function needProduct(slug: string): FactoryManifest {
    const product = getProduct(slug);
    if (!product) throw new Error("Unknown product");
    return product.manifest;
  }

  function getCard(id: string): Card | null {
    const row = db.prepare("SELECT * FROM cards WHERE id = ?").get(id);
    return row ? cardFromRow(row) : null;
  }

  function listCards(slug: string, id?: string): Card[] {
    const cards = db.prepare("SELECT * FROM cards WHERE product_slug = ? ORDER BY created_at DESC, rowid DESC")
      .all(slug).map(cardFromRow);
    if (!id || id === "global") return cards;
    const board = getBoard(slug, id);
    return board ? cards.filter((card) => cardMatchesBoard(card, board)) : [];
  }

  return {
    close: () => db.close(),
    transaction,
    upsertProduct(manifest) {
      transaction(() => {
        writeManifest(manifest);
        const slug = manifest.product.slug;
        for (const board of manifest.boards) putBoard(slug, board);
        const retained = new Set(manifest.boards.map(({ id }) => id));
        const existing = db.prepare("SELECT id FROM boards WHERE product_slug = ?").all(slug);
        for (const { id } of existing) {
          if (!retained.has(id as string)) removeBoard(slug, id as string);
        }
      });
    },
    listProducts: () => db.prepare(`${productSelect} ORDER BY p.slug`).all().map(productFromRow),
    getProduct,
    setLastSynced(slug, syncedAt) {
      db.prepare(`INSERT INTO sync_state VALUES (?, ?)
        ON CONFLICT(product_slug) DO UPDATE SET updated_after = excluded.updated_after
        WHERE excluded.updated_after >= sync_state.updated_after`).run(slug, syncedAt);
    },
    listBoards(slug) {
      const product = getProduct(slug);
      if (!product) return [];
      const cards = listCards(slug);
      return product.manifest.boards.map((board): BoardWithCounts => {
        const counts = { intake: 0, ready: 0, building: 0, in_review: 0, done: 0 };
        let total = 0;
        for (const card of cards) {
          if (!cardMatchesBoard(card, board)) continue;
          counts[card.column]++;
          total++;
        }
        return { ...board, counts, total };
      });
    },
    getBoard,
    createBoard(slug, board) {
      return transaction(() => {
        const manifest = needProduct(slug);
        if (getBoard(slug, board.id)) throw new Error("Board already exists");
        putBoard(slug, board);
        writeManifest({ ...manifest, boards: [...manifest.boards, board] });
        return board;
      });
    },
    updateBoard(slug, id, patch) {
      return transaction(() => {
        const current = getBoard(slug, id);
        if (!current) return null;
        const manifest = needProduct(slug);
        const board = { ...current, ...patch };
        putBoard(slug, board);
        writeManifest({ ...manifest, boards: manifest.boards.map((existing) => existing.id === id ? board : existing) });
        return board;
      });
    },
    deleteBoard(slug, id) {
      return transaction(() => {
        const board = getBoard(slug, id);
        if (!board || board.builtin || id === "global") return false;
        const manifest = needProduct(slug);
        removeBoard(slug, id);
        writeManifest({ ...manifest, boards: manifest.boards.filter((item) => item.id !== id) });
        return true;
      });
    },
    listCards,
    getCard,
    findCardByIssueNumber(slug, number) {
      const row = db.prepare(`SELECT * FROM cards WHERE product_slug = ? AND issue_json IS NOT NULL
        AND json_extract(issue_json, '$.number') = ?`).get(slug, number);
      return row ? cardFromRow(row) : null;
    },
    createCard(input) {
      const timestamp = now();
      const row = db.prepare(`INSERT INTO cards
        (id, product_slug, board_id, "column", priority, kind, title, body, paths_json, issue_json,
          route_json, label_sync, support_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`).get(
        input.id, input.productSlug, input.boardId, input.column, input.priority, input.kind,
        input.title, input.body, JSON.stringify(input.paths), input.issue && JSON.stringify(input.issue),
        JSON.stringify(input.route), input.labelSync, input.support ? JSON.stringify(input.support) : null, timestamp, timestamp
      )!;
      return cardFromRow(row);
    },
    updateCard(id, patch) {
      return transaction(() => {
        const current = getCard(id);
        if (!current) return null;
        if (patch.planApproval === "none" || planInputsChanged(current, patch)) {
          patch = { ...patch, planApproval: "none", planRunId: null, bundleCardId: null, sizeException: null };
        }
        return updateRow("cards", id, patch, {
          boardId: "board_id", column: '"column"', priority: "priority", kind: "kind", title: "title", body: "body",
          paths: "paths_json", issue: "issue_json", route: "route_json", planApproval: "plan_approval", planRunId: "plan_run_id", bundleCardId: "bundle_card_id", sizeException: "size_exception_json", prUrl: "pr_url",
          labelSync: "label_sync", latestRunStatus: "latest_run_status", latestVerdict: "latest_verdict",
          latestError: "latest_error", support: "support_json", updatedAt: "updated_at"
        }, cardFromRow, { updatedAt: now() });
      });
    },
    countActiveBuilds(slug) {
      const row = db.prepare(`SELECT COUNT(*) AS total FROM runs
        WHERE product_slug = ? AND status IN ('building', 'verifying', 'reviewing')`).get(slug);
      return Number(row?.total ?? 0);
    },
    countRecentRuns(slug, mode, sinceIso) {
      const row = db.prepare(`SELECT COUNT(*) AS total FROM runs
        WHERE product_slug = ? AND mode = ? AND created_at >= ?`).get(slug, mode, sinceIso);
      return Number(row?.total ?? 0);
    },
    countOpenPrCards(slug) {
      const row = db.prepare(`SELECT COUNT(*) AS total FROM cards c WHERE c.product_slug = ?
        AND c."column" IN ('building', 'in_review')
        AND (c.pr_url IS NOT NULL OR COALESCE((
          SELECT r.status FROM runs r WHERE r.card_id = c.id ORDER BY r.created_at DESC, r.rowid DESC LIMIT 1
        ), c.latest_run_status) = 'pr_ready')`).get(slug);
      return Number(row?.total ?? 0);
    },
    listRunsForCard(id, limit = 20) {
      return db.prepare("SELECT * FROM runs WHERE card_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?")
        .all(id, limit).map(enrichRunRow);
    },
    getRun(id) {
      const row = db.prepare("SELECT * FROM runs WHERE id = ?").get(id);
      return row ? enrichRunRow(row) : null;
    },
    getActiveRunForCard(id) {
      const row = db.prepare(`SELECT * FROM runs WHERE card_id = ? AND status IN (${activeStatusesSql})`).get(id);
      return row ? enrichRunRow(row) : null;
    },
    createRun(run) {
      const row = db.prepare(`INSERT INTO runs
        (id, card_id, product_slug, mode, dry_run, publish_pr, branch_pushed, status, route_json, branch, worktree, base_sha, head_sha,
          pr_url, verdict, error, started_at, finished_at, created_at, plan_digest)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`).get(
        run.id, run.cardId, run.productSlug, run.mode, Number(run.dryRun),
        Number(Boolean(run.publishPr)), Number(Boolean(run.branchPushed)),
        run.status, JSON.stringify(run.route),
        run.branch, run.worktree, run.baseSha, run.headSha, run.prUrl, run.verdict, run.error,
        run.startedAt, run.finishedAt, run.createdAt, run.planDigest ?? null
      )!;
      return enrichRunRow(row);
    },
    updateRun(id, patch) {
      return updateRow("runs", id, patch, {
        status: "status", baseSha: "base_sha", planDigest: "plan_digest", headSha: "head_sha", prUrl: "pr_url", verdict: "verdict",
        error: "error", startedAt: "started_at", finishedAt: "finished_at"
      }, enrichRunRow);
    },
    appendRunEvent(runId, event, data) {
      return appendEvent(runId, event, data);
    },
    lastRunEventAt(runId) {
      const row = db.prepare("SELECT created_at FROM run_events WHERE run_id = ? ORDER BY seq DESC LIMIT 1").get(runId);
      return row ? row.created_at as string : null;
    },
    listRunEvents(runId, afterSeq = 0) {
      return db.prepare("SELECT * FROM run_events WHERE run_id = ? AND seq > ? ORDER BY seq")
        .all(runId, afterSeq).map(eventFromRow);
    },
    recordActivity(entry) {
      const record: ActivityRecord = { ...entry, id: randomUUID(), createdAt: now() };
      db.prepare("INSERT INTO activity VALUES (?, ?, ?, ?, ?)")
        .run(record.id, record.productSlug, record.cardId, JSON.stringify(entry), record.createdAt);
      return record;
    },
    listActivity(slug, sinceIso) {
      return db.prepare("SELECT * FROM activity WHERE product_slug = ? AND created_at >= ? ORDER BY created_at DESC, rowid DESC")
        .all(slug, sinceIso).map((row) => ({ ...JSON.parse(row.entry_json as string), id: row.id, createdAt: row.created_at }));
    },
    recordOutbox(entry) {
      const record: OutboxRecord = { ...entry, id: randomUUID(), createdAt: now() };
      db.prepare("INSERT INTO outbox VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(record.id, record.productSlug, record.cadence, record.status, record.detail, record.markdown, record.createdAt);
      return record;
    },
    listOutbox(slug, limit = 20) {
      return db.prepare("SELECT *, product_slug AS productSlug, created_at AS createdAt FROM outbox WHERE product_slug = ? ORDER BY created_at DESC, rowid DESC LIMIT ?")
        .all(slug, limit).map(({ product_slug, created_at, ...record }) => record as unknown as OutboxRecord);
    },
    getIdempotency(key) {
      const row = db.prepare("SELECT request_hash, response_json FROM idempotency WHERE key = ?").get(key);
      return row ? { requestHash: row.request_hash as string, responseJson: row.response_json as string } : null;
    },
    saveIdempotency(key, hash, response) {
      db.prepare("INSERT INTO idempotency VALUES (?, ?, ?, ?)").run(key, hash, response, now());
    },
    createWorkerEnrolment(tokenHash, expiresAt) {
      db.prepare("INSERT INTO worker_enrolments (token_hash, expires_at) VALUES (?, ?)")
        .run(tokenHash, expiresAt);
    },
    enrolWorker(tokenHash, worker, workerTokenHash) {
      return transaction(() => {
        const consumed = db.prepare(`UPDATE worker_enrolments SET used_at = ?
          WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?`).run(now(), tokenHash, now());
        if (!consumed.changes) return false;
        db.prepare(`INSERT INTO workers
          (id, name, token_hash, capabilities_json, enrolled_at) VALUES (?, ?, ?, ?, ?)`)
          .run(worker.id, worker.name, workerTokenHash, JSON.stringify(worker.capabilities), worker.enrolledAt);
        return true;
      });
    },
    getWorkerByTokenHash(tokenHash) {
      const supplied = Buffer.from(tokenHash, "hex");
      let match: Row | null = null;
      for (const row of db.prepare("SELECT * FROM workers WHERE revoked_at IS NULL").all()) {
        const expected = Buffer.from(row.token_hash as string, "hex");
        if (expected.length === supplied.length && timingSafeEqual(expected, supplied)) match = row;
      }
      return match ? workerFromRow(match) : null;
    },
    listWorkers() {
      return db.prepare("SELECT * FROM workers ORDER BY enrolled_at DESC").all().map(workerFromRow);
    },
    listWorkerSummaries(staleSeconds = WORKER_STALE_SECONDS) {
      const nowMs = Date.now();
      const workers = db.prepare("SELECT * FROM workers ORDER BY enrolled_at DESC").all().map(workerFromRow);
      const activeByWorker = new Map<string, WorkerActiveRunSummary[]>();
      const activeRows = db.prepare(`SELECT id, card_id, product_slug, status, worker_id, lease_expires_at
        FROM runs WHERE worker_id IS NOT NULL AND status IN (${activeStatusesSql}) ORDER BY created_at, rowid`).all();
      for (const row of activeRows) {
        const workerId = row.worker_id as string;
        const list = activeByWorker.get(workerId) ?? [];
        list.push({
          id: row.id as string,
          cardId: row.card_id as string,
          productSlug: row.product_slug as string,
          status: row.status as Run["status"],
          leaseExpiresAt: (row.lease_expires_at as string | null) ?? null
        });
        activeByWorker.set(workerId, list);
      }
      return workers.map((worker): WorkerSummary => {
        const { status, lastHeartbeatAgeSeconds } = workerStatusFromRecord(worker, nowMs, staleSeconds);
        const activeRuns = activeByWorker.get(worker.id) ?? [];
        return {
          ...worker,
          status,
          lastHeartbeatAgeSeconds,
          capacity: {
            maxConcurrentRuns: workerMaxConcurrentRuns(worker.capabilities),
            activeRuns: activeRuns.length
          },
          activeRuns
        };
      });
    },
    heartbeatWorker(id, capabilities) {
      const row = db.prepare(`UPDATE workers SET capabilities_json = ?, last_heartbeat_at = ?
        WHERE id = ? AND revoked_at IS NULL RETURNING *`).get(JSON.stringify(capabilities), now(), id);
      return row ? workerFromRow(row) : null;
    },
    revokeWorker(id) {
      return transaction(() => {
        sweepLeases();
        const revoked = db.prepare("UPDATE workers SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
          .run(now(), id).changes > 0;
        if (revoked) failRemoteRuns("worker_id = ?", id, "worker_lost");
        return revoked;
      });
    },
    markRunRemote(runId, binding = null) {
      const approvedPlan = binding?.approvedPlan ?? null;
      const planScopeDigest = binding?.planScopeDigest ?? null;
      return db.prepare(`UPDATE runs SET remote = 1, approved_plan_run_id = ?, approved_plan_sha256 = ?, plan_scope_digest = ?
        WHERE id = ? AND status = 'queued' AND worker_id IS NULL`)
        .run(approvedPlan?.runId ?? null, approvedPlan?.sha256 ?? null, planScopeDigest, runId).changes > 0;
    },
    claimRun(workerId, leaseSeconds) {
      return transaction(() => {
        sweepLeases();
        const workerRow = db.prepare("SELECT * FROM workers WHERE id = ? AND revoked_at IS NULL").get(workerId);
        if (!workerRow) return null;
        const capabilities = workerFromRow(workerRow).capabilities;
        const max = (capabilities.capacity as { maxConcurrentRuns?: number } | undefined)?.maxConcurrentRuns ?? 0;
        const held = Number(db.prepare(`SELECT COUNT(*) AS n FROM runs WHERE worker_id = ?
          AND status IN (${activeStatusesSql})`).get(workerId)?.n);
        if (held >= max) return null;
        for (const row of db.prepare(`SELECT * FROM runs WHERE remote = 1 AND status = 'queued' AND worker_id IS NULL
          ORDER BY created_at, rowid`).all()) {
          const candidate = runFromRow(row);
          if (!workerSupportsRun(capabilities, candidate.productSlug, candidate.mode, candidate.route)) continue;
          const leaseId = randomUUID();
          const stamp = now();
          const leaseExpiresAt = new Date(Date.now() + leaseSeconds * 1000).toISOString();
          const claimed = db.prepare(`UPDATE runs SET worker_id = ?, lease_id = ?, lease_expires_at = ?, started_at = COALESCE(started_at, ?)
            WHERE id = ? AND worker_id IS NULL AND status = 'queued' RETURNING *`).get(workerId, leaseId, leaseExpiresAt, stamp, candidate.id);
          if (claimed) {
            const approvedPlan = claimed.approved_plan_run_id && claimed.approved_plan_sha256
              ? { runId: claimed.approved_plan_run_id as string, sha256: claimed.approved_plan_sha256 as string }
              : null;
            const planScopeDigest = (claimed.plan_scope_digest as string | null) ?? null;
            const publishPr = Boolean(claimed.publish_pr);
            return { run: runFromRow(claimed), workerId, leaseId, leaseExpiresAt, approvedPlan, planScopeDigest, publishPr } satisfies RunLease;
          }
        }
        return null;
      });
    },
    extendLeases(workerId, leaseSeconds) {
      db.prepare(`UPDATE runs SET lease_expires_at = ? WHERE worker_id = ? AND status IN (${activeStatusesSql})`)
        .run(new Date(Date.now() + leaseSeconds * 1000).toISOString(), workerId);
    },
    touchWorkerLease(workerId, runId, leaseId, leaseSeconds) {
      return transaction(() => {
        sweepLeases();
        const row = db.prepare("SELECT worker_id, lease_id, status FROM runs WHERE id = ?").get(runId);
        if (!row || row.worker_id !== workerId || row.lease_id !== leaseId || !activeStatuses.has(row.status as string)) {
          return false;
        }
        db.prepare("UPDATE runs SET lease_expires_at = ? WHERE id = ?")
          .run(new Date(Date.now() + leaseSeconds * 1000).toISOString(), runId);
        return true;
      });
    },
    getWorkerRunControl(workerId, runId, leaseId) {
      return transaction(() => {
        sweepLeases();
        const row = db.prepare("SELECT worker_id, lease_id, status, cancel_requested_at, lease_expires_at FROM runs WHERE id = ?").get(runId);
        if (!row || row.worker_id !== workerId || row.lease_id !== leaseId || !activeStatuses.has(row.status as string)) {
          return null;
        }
        return {
          cancel: row.cancel_requested_at !== null,
          leaseExpiresAt: row.lease_expires_at as string
        };
      });
    },
    failClaimedRun(workerId, runId, leaseId, status, error) {
      return transaction(() => {
        sweepLeases();
        const row = db.prepare("SELECT card_id, mode, worker_id, lease_id, status FROM runs WHERE id = ?").get(runId);
        if (!row || row.worker_id !== workerId || row.lease_id !== leaseId || !activeStatuses.has(row.status as string)) {
          return false;
        }
        const stamp = now();
        db.prepare("UPDATE runs SET status = ?, error = ?, finished_at = ? WHERE id = ?").run(status, error, stamp, runId);
        db.prepare(`UPDATE cards SET latest_run_status = ?, latest_verdict = NULL, latest_error = ?,
          plan_approval = 'none', plan_run_id = NULL, bundle_card_id = NULL, size_exception_json = NULL, updated_at = ? WHERE id = ?`)
          .run(status, error, stamp, row.card_id as string);
        const card = getCard(row.card_id as string);
        if (card) {
          const entry = {
            productSlug: card.productSlug, cardId: card.id, cardTitle: card.title, kind: "run_finished",
            summary: `${row.mode} run ${status}: ${error}`,
            runStatus: status, verdict: null, prUrl: null
          };
          db.prepare("INSERT INTO activity VALUES (?, ?, ?, ?, ?)").run(
            randomUUID(), card.productSlug, card.id, JSON.stringify(entry), stamp
          );
        }
        appendEvent(runId, "phase", { status, message: error });
        appendEvent(runId, "done", { status, verdict: null, error });
        return true;
      });
    },
    getRunLease(runId) {
      const row = db.prepare(`SELECT remote, worker_id, lease_id, lease_expires_at,
        approved_plan_run_id, approved_plan_sha256, plan_scope_digest, publish_pr FROM runs WHERE id = ?`).get(runId);
      if (!row) return null;
      const approvedPlan = row.approved_plan_run_id && row.approved_plan_sha256
        ? { runId: row.approved_plan_run_id as string, sha256: row.approved_plan_sha256 as string }
        : null;
      return {
        remote: Boolean(row.remote),
        workerId: row.worker_id as string | null, leaseId: row.lease_id as string | null,
        leaseExpiresAt: row.lease_expires_at as string | null,
        approvedPlan,
        planScopeDigest: (row.plan_scope_digest as string | null) ?? null,
        publishPr: Boolean(row.publish_pr)
      };
    },
    recordWorkerProgress(workerId, runId, leaseId, seq, events, status, leaseSeconds) {
      return transaction(() => {
        sweepLeases();
        const row = db.prepare("SELECT * FROM runs WHERE id = ?").get(runId);
        if (!row || row.worker_id !== workerId || row.lease_id !== leaseId || !activeStatuses.has(row.status as string)) {
          return { outcome: "lease_lost" as const, lastSeq: 0 };
        }
        const lastSeq = Number(row.progress_seq);
        if (seq <= lastSeq) return { outcome: "duplicate" as const, lastSeq };
        if (seq !== lastSeq + 1) return { outcome: "seq_gap" as const, lastSeq };
        for (const data of events) appendEvent(runId, "log", data);
        const nextStatus = row.cancel_requested_at ? null : status;
        if (nextStatus) appendEvent(runId, "phase", { status: nextStatus });
        db.prepare(`UPDATE runs SET progress_seq = ?, lease_expires_at = ?${nextStatus ? ", status = ?" : ""} WHERE id = ?`)
          .run(...[seq, new Date(Date.now() + leaseSeconds * 1000).toISOString(), ...(nextStatus ? [nextStatus] : []), runId]);
        let movedToBuilding = false;
        if (nextStatus) {
          const stamp = now();
          const card = getCard(row.card_id as string);
          if (nextStatus === "building" && row.mode !== "plan" && card && (card.column === "intake" || card.column === "ready")) {
            movedToBuilding = true;
            db.prepare('UPDATE cards SET latest_run_status = ?, "column" = \'building\', updated_at = ? WHERE id = ?')
              .run(nextStatus, stamp, card.id);
            const entry = {
              productSlug: card.productSlug, cardId: card.id, cardTitle: card.title, kind: "column_change",
              summary: `Moved to building by factory run ${runId}`,
              fromColumn: card.column, toColumn: "building"
            };
            db.prepare("INSERT INTO activity VALUES (?, ?, ?, ?, ?)").run(
              randomUUID(), card.productSlug, card.id, JSON.stringify(entry), stamp
            );
          } else {
            db.prepare("UPDATE cards SET latest_run_status = ?, updated_at = ? WHERE id = ?")
              .run(nextStatus, stamp, row.card_id as string);
          }
        }
        return { outcome: "accepted" as const, lastSeq: seq, ...(movedToBuilding ? { movedToBuilding } : {}) };
      });
    },
    recordWorkerResult(workerId, runId, leaseId, resultId, result) {
      return transaction(() => {
        sweepLeases();
        const row = db.prepare("SELECT * FROM runs WHERE id = ?").get(runId);
        if (!row || row.worker_id !== workerId) return "stale_result" as const;
        if (row.result_id === resultId) return "duplicate" as const;
        if (row.result_id || row.lease_id !== leaseId || !activeStatuses.has(row.status as string)) {
          return "stale_result" as const;
        }
        if (row.base_sha && row.base_sha !== result.baseSha) return "stale_result" as const;
        // Mode-appropriate terminal transitions only.
        if (row.mode === "plan" && result.status === "pr_ready") return "stale_result" as const;
        if (row.mode === "build" && result.status === "planned") return "stale_result" as const;
        // Cancellation only permits an acknowledgement, never a late success or other terminal outcome.
        if (row.cancel_requested_at && (result.status !== "failed" || result.error !== "cancelled")) {
          return "stale_result" as const;
        }
        // A pinned approved plan must be echoed back unchanged on completion and never mismatched.
        if (row.approved_plan_sha256) {
          const echoed = result.approvedPlanSha256 ?? null;
          if (result.status === "pr_ready" && echoed !== row.approved_plan_sha256) return "stale_result" as const;
          if (echoed !== null && echoed !== row.approved_plan_sha256) return "stale_result" as const;
        }
        if (String(row.lease_expires_at) <= now()) return "stale_result" as const;
        const stamp = now();
        const nextBaseSha = row.base_sha ? row.base_sha as string : result.baseSha;
        const nextPlanDigest = result.planDigest ?? (row.plan_digest as string | null);
        const branchPushed = Number(Boolean(result.branchPushed));
        const priorCard = getCard(row.card_id as string);
        db.prepare(`UPDATE runs SET result_id = ?, status = ?, verdict = ?, head_sha = ?, base_sha = ?, plan_digest = ?, branch_pushed = ?, error = ?, finished_at = ?
          WHERE id = ?`).run(resultId, result.status, result.verdict, result.headSha, nextBaseSha, nextPlanDigest, branchPushed, result.error, stamp, runId);
        let movedFrom: Card["column"] | null = null;
        if (result.status === "planned") {
          db.prepare(`UPDATE cards SET latest_run_status = ?, latest_verdict = ?, latest_error = ?,
            plan_approval = 'pending', plan_run_id = ?, bundle_card_id = NULL, size_exception_json = NULL, updated_at = ? WHERE id = ?`)
            .run(result.status, result.verdict, result.error, runId, stamp, row.card_id as string);
        } else if (result.status === "pr_ready") {
          const shouldMove = priorCard !== null && priorCard.column !== "in_review" && priorCard.column !== "done";
          if (shouldMove) movedFrom = priorCard.column;
          db.prepare(`UPDATE cards SET latest_run_status = ?, latest_verdict = ?, latest_error = ?,
            plan_approval = 'none', plan_run_id = NULL, bundle_card_id = NULL, size_exception_json = NULL${shouldMove ? ', "column" = \'in_review\'' : ""}, updated_at = ? WHERE id = ?`)
            .run(result.status, result.verdict, result.error, stamp, row.card_id as string);
        } else if (result.status === "blocked" && row.mode === "plan") {
          db.prepare(`UPDATE cards SET latest_run_status = ?, latest_verdict = ?, latest_error = ?,
            size_exception_json = NULL, updated_at = ? WHERE id = ?`)
            .run(result.status, result.verdict, result.error, stamp, row.card_id as string);
        } else {
          db.prepare("UPDATE cards SET latest_run_status = ?, latest_verdict = ?, latest_error = ?, updated_at = ? WHERE id = ?")
            .run(result.status, result.verdict, result.error, stamp, row.card_id as string);
        }
        const card = getCard(row.card_id as string);
        if (card) {
          if (movedFrom) {
            const moveEntry = {
              productSlug: card.productSlug, cardId: card.id, cardTitle: card.title, kind: "column_change",
              summary: `Moved to in_review by factory run ${runId}`,
              fromColumn: movedFrom, toColumn: "in_review"
            };
            db.prepare("INSERT INTO activity VALUES (?, ?, ?, ?, ?)").run(
              randomUUID(), card.productSlug, card.id, JSON.stringify(moveEntry), stamp
            );
          }
          const entry = {
            productSlug: card.productSlug, cardId: card.id, cardTitle: card.title, kind: "run_finished",
            summary: result.error ? `${row.mode} run ${result.status}: ${result.error}` : `${row.mode} run ${result.status}`,
            runStatus: result.status, verdict: result.verdict, prUrl: null
          };
          db.prepare("INSERT INTO activity VALUES (?, ?, ?, ?, ?)").run(
            randomUUID(), card.productSlug, card.id, JSON.stringify(entry), stamp
          );
        }
        if (result.status === "planned" || result.status === "pr_ready" || result.status === "blocked") {
          const message = result.status === "planned" ? "Plan Card ready for approval."
            : result.status === "blocked" ? result.error : "PR preview ready.";
          appendEvent(runId, "phase", { status: result.status, message });
        }
        appendEvent(runId, "done", { status: result.status, verdict: result.verdict, error: result.error });
        return "accepted" as const;
      });
    },
    requestRunCancel(runId) {
      return transaction(() => {
        sweepLeases();
        const row = db.prepare("SELECT * FROM runs WHERE id = ?").get(runId);
        if (!row || !row.remote) return "not_remote" as const;
        if (!activeStatuses.has(row.status as string)) return "not_active" as const;
        if (!row.worker_id) {
          const stamp = now();
          db.prepare("UPDATE runs SET status = 'failed', error = 'cancelled', finished_at = ? WHERE id = ?").run(stamp, runId);
          db.prepare("UPDATE cards SET latest_run_status = 'failed', latest_verdict = NULL, latest_error = 'cancelled', updated_at = ? WHERE id = ?")
            .run(stamp, row.card_id as string);
          appendEvent(runId, "done", { status: "failed", verdict: null, error: "cancelled" });
          return "cancelled" as const;
        }
        db.prepare("UPDATE runs SET cancel_requested_at = COALESCE(cancel_requested_at, ?) WHERE id = ?").run(now(), runId);
        return "requested" as const;
      });
    },
    listCancelRequests(workerId) {
      return db.prepare(`SELECT id FROM runs WHERE worker_id = ? AND cancel_requested_at IS NOT NULL
        AND status IN (${activeStatusesSql}) ORDER BY created_at, rowid`).all(workerId).map((row) => row.id as string);
    },
    expireLeases() {
      if (!inTransaction) {
        const cutoff = new Date(Date.now() - CANCEL_GRACE_SECONDS * 1000).toISOString();
        const due = db.prepare(`SELECT 1 FROM runs WHERE worker_id IS NOT NULL AND status IN (${activeStatusesSql})
          AND (cancel_requested_at <= ? OR lease_expires_at <= ?) LIMIT 1`).get(cutoff, now());
        const queuedDue = !due && workerQueueTimeoutMs > 0 && db.prepare(`SELECT 1 FROM runs
          WHERE remote = 1 AND worker_id IS NULL AND status = 'queued' AND created_at <= ? LIMIT 1`)
          .get(new Date(Date.now() - workerQueueTimeoutMs).toISOString());
        if (!due && !queuedDue) return 0;
      }
      return transaction(sweepLeases);
    },
    recordLabelCreate(slug, label) {
      db.prepare("INSERT OR IGNORE INTO label_creates VALUES (?, ?, ?)").run(slug, label, now());
    }
  };

  function queuedWaitReason(run: Run, nowMs: number): "no_worker" | "workers_busy" | null {
    const activeWorkers = db.prepare("SELECT * FROM workers WHERE revoked_at IS NULL AND last_heartbeat_at IS NOT NULL")
      .all().map(workerFromRow);
    if (activeWorkers.length === 0) return "no_worker";
    const heldRows = db.prepare(`SELECT worker_id, COUNT(*) AS n FROM runs
      WHERE worker_id IS NOT NULL AND status IN (${activeStatusesSql}) GROUP BY worker_id`).all();
    const heldByWorker = new Map<string, number>();
    for (const row of heldRows) heldByWorker.set(row.worker_id as string, Number(row.n));
    let eligibleOnline = false;
    for (const worker of activeWorkers) {
      const age = heartbeatAgeSeconds(worker.lastHeartbeatAt, nowMs);
      if (age === null || age > WORKER_STALE_SECONDS) continue;
      const max = workerMaxConcurrentRuns(worker.capabilities);
      if (max < 1) continue;
      if (!workerSupportsRun(worker.capabilities, run.productSlug, run.mode, run.route)) continue;
      eligibleOnline = true;
      const held = heldByWorker.get(worker.id) ?? 0;
      if (held < max) return null;
    }
    return eligibleOnline ? "workers_busy" : "no_worker";
  }

  function enrichRunRow(row: Row): Run {
    const run = runFromRow(row);
    if (!row.remote) return run;
    const nowMs = Date.now();
    const workerId = (row.worker_id as string | null) ?? null;
    const workerRow = workerId
      ? db.prepare("SELECT name, last_heartbeat_at FROM workers WHERE id = ?").get(workerId)
      : undefined;
    const leaseExpiresAt = (row.lease_expires_at as string | null) ?? null;
    let leaseState: RunLeaseState;
    if (!activeStatuses.has(run.status)) {
      leaseState = run.error === "worker_lost" ? "lost" : "finished";
    } else if (!workerId) {
      leaseState = "unclaimed";
    } else if (row.cancel_requested_at !== null) {
      leaseState = "cancelling";
    } else if (leaseExpiresAt !== null && Date.parse(leaseExpiresAt) <= nowMs) {
      leaseState = "expired";
    } else {
      leaseState = "leased";
    }
    const waitReason = run.status === "queued" && !workerId
      ? queuedWaitReason(run, nowMs)
      : null;
    return {
      ...run,
      remote: true,
      worker: {
        workerId,
        workerName: (workerRow?.name as string | null) ?? null,
        leaseState,
        leaseExpiresAt,
        lastHeartbeatAgeSeconds: heartbeatAgeSeconds((workerRow?.last_heartbeat_at as string | null) ?? null, nowMs),
        waitReason
      }
    };
  }

  function appendEvent(runId: string, event: RunEventRecord["event"], data: Record<string, unknown>): RunEventRecord {
    const row = db.prepare(`INSERT INTO run_events (run_id, seq, event, data_json, created_at)
      VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM run_events WHERE run_id = ?), ?, ?, ?) RETURNING *`)
      .get(runId, runId, event, JSON.stringify(cleanEventData(event, data)), now())!;
    return eventFromRow(row);
  }

  /** Fails cancelled runs whose worker missed the grace period, and runs whose lease lapsed. */
  function sweepLeases(): number {
    const cutoff = new Date(Date.now() - CANCEL_GRACE_SECONDS * 1000).toISOString();
    const cancelled = failRemoteRuns("cancel_requested_at <= ?", cutoff, "cancelled");
    const expired = failRemoteRuns("lease_expires_at <= ?", now(), "worker_lost");
    const timedOut = workerQueueTimeoutMs > 0
      ? failRemoteRuns("created_at <= ? AND status = 'queued'", new Date(Date.now() - workerQueueTimeoutMs).toISOString(), "worker_queue_timeout", false)
      : 0;
    return cancelled + expired + timedOut;
  }

  function failRemoteRuns(where: string, value: string, error: "worker_lost" | "cancelled" | "worker_queue_timeout", claimed = true): number {
    const stamp = now();
    const rows = db.prepare(`UPDATE runs SET status = 'failed', error = ?, finished_at = ?
      WHERE ${where} AND remote = 1 AND worker_id IS ${claimed ? "NOT NULL" : "NULL"}
        AND status IN (${activeStatusesSql}) RETURNING id, card_id`)
      .all(error, stamp, value);
    for (const row of rows) {
      appendEvent(row.id as string, "done", { status: "failed", verdict: null, error });
      db.prepare("UPDATE cards SET latest_run_status = 'failed', latest_verdict = NULL, latest_error = ?, updated_at = ? WHERE id = ?")
        .run(error, stamp, row.card_id as string);
    }
    return rows.length;
  }

  function updateRow<T>(
    table: "cards" | "runs", id: string, patch: object, columns: Record<string, string>,
    fromRow: (row: Row) => T, extra: object = {}
  ): T | null {
    const entries = Object.entries({ ...patch, ...extra }).filter(([key, value]) =>
      Object.hasOwn(columns, key) && value !== undefined
    );
    const assignments = entries.map(([key]) => `${columns[key]} = ?`).join(", ");
    const values = entries.map(([key, value]): SQLInputValue =>
      columns[key]?.endsWith("_json") && value !== null ? JSON.stringify(value) : value as SQLInputValue
    );
    const row = assignments
      ? db.prepare(`UPDATE ${table} SET ${assignments} WHERE id = ? RETURNING *`).get(...values, id)
      : db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id);
    return row ? fromRow(row) : null;
  }
}
