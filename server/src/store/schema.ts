import { ACTIVE_RUN_STATUSES } from "@infinite-arms/shared";

// Only constant, application-defined status values are interpolated here.
export const activeStatusesSql = ACTIVE_RUN_STATUSES.map(status => `'${status}'`).join(", ");

export const schema = `
CREATE TABLE IF NOT EXISTS products (
  slug TEXT PRIMARY KEY,
  manifest_json TEXT NOT NULL,
  loaded_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS boards (
  product_slug TEXT NOT NULL REFERENCES products(slug),
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  builtin INTEGER NOT NULL,
  filter_json TEXT NOT NULL,
  verify_json TEXT NOT NULL,
  PRIMARY KEY (product_slug, id)
);
CREATE TABLE IF NOT EXISTS cards (
  id TEXT PRIMARY KEY,
  product_slug TEXT NOT NULL REFERENCES products(slug),
  board_id TEXT NOT NULL,
  "column" TEXT NOT NULL CHECK ("column" IN ('intake', 'ready', 'building', 'in_review', 'done')),
  priority TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  paths_json TEXT NOT NULL,
  issue_json TEXT,
  route_json TEXT NOT NULL,
  plan_approval TEXT NOT NULL DEFAULT 'none',
  pr_url TEXT,
  label_sync TEXT NOT NULL,
  latest_run_status TEXT,
  latest_verdict TEXT,
  latest_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (product_slug, board_id) REFERENCES boards(product_slug, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS cards_by_issue
  ON cards (product_slug, json_extract(issue_json, '$.number')) WHERE issue_json IS NOT NULL;

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  card_id TEXT NOT NULL REFERENCES cards(id),
  product_slug TEXT NOT NULL REFERENCES products(slug),
  mode TEXT NOT NULL,
  dry_run INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN (
    'queued', 'planning', 'planned', 'building', 'verifying', 'reviewing', 'pr_ready', 'failed', 'blocked'
  )),
  route_json TEXT NOT NULL,
  branch TEXT NOT NULL,
  worktree TEXT NOT NULL,
  base_sha TEXT NOT NULL,
  head_sha TEXT,
  pr_url TEXT,
  verdict TEXT,
  error TEXT,
  started_at TEXT,
  finished_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS runs_by_card ON runs (card_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS runs_one_active ON runs (card_id)
  WHERE status IN (${activeStatusesSql});
CREATE TABLE IF NOT EXISTS run_events (
  run_id TEXT NOT NULL REFERENCES runs(id),
  seq INTEGER NOT NULL,
  event TEXT NOT NULL,
  data_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (run_id, seq)
);
CREATE TABLE IF NOT EXISTS activity (
  id TEXT PRIMARY KEY,
  product_slug TEXT NOT NULL REFERENCES products(slug),
  card_id TEXT NOT NULL REFERENCES cards(id),
  entry_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS activity_by_product ON activity (product_slug, created_at DESC);
CREATE TABLE IF NOT EXISTS outbox (
  id TEXT PRIMARY KEY,
  product_slug TEXT NOT NULL REFERENCES products(slug),
  cadence TEXT NOT NULL,
  status TEXT NOT NULL,
  detail TEXT NOT NULL,
  markdown TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS outbox_by_product ON outbox (product_slug, created_at DESC);
CREATE TABLE IF NOT EXISTS idempotency (
  key TEXT PRIMARY KEY,
  request_hash TEXT NOT NULL,
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sync_state (
  product_slug TEXT PRIMARY KEY REFERENCES products(slug),
  updated_after TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS label_creates (
  product_slug TEXT NOT NULL REFERENCES products(slug),
  label TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (product_slug, label)
);
CREATE TABLE IF NOT EXISTS worker_enrolments (
  token_hash TEXT PRIMARY KEY,
  expires_at TEXT NOT NULL,
  used_at TEXT
);
CREATE TABLE IF NOT EXISTS workers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  capabilities_json TEXT NOT NULL,
  enrolled_at TEXT NOT NULL,
  last_heartbeat_at TEXT,
  revoked_at TEXT
);
`;

// Version 1 stored an approval flag without the identity of the approved
// document. Preserve all cards, runs and artifacts, but require fresh sign-off.
export const bindPlanMigration = `
ALTER TABLE cards ADD COLUMN plan_run_id TEXT REFERENCES runs(id);
ALTER TABLE runs ADD COLUMN plan_digest TEXT;
UPDATE cards SET plan_approval = 'none' WHERE plan_approval <> 'none';
PRAGMA user_version = 2;
`;

// Version 3 adds optional support triage & grouping metadata onto cards without
// touching existing approvals, runs, or artifacts.
export const supportMetadataMigration = `
ALTER TABLE cards ADD COLUMN support_json TEXT;
PRAGMA user_version = 3;
`;

export const bundleCardMigration = `
ALTER TABLE cards ADD COLUMN bundle_card_id TEXT REFERENCES cards(id);
PRAGMA user_version = 4;
`;

// Version 6 pins a run to one worker under a lease. Only runs marked remote are claimable.
export const workerLeaseMigration = `
ALTER TABLE runs ADD COLUMN remote INTEGER NOT NULL DEFAULT 0;
ALTER TABLE runs ADD COLUMN worker_id TEXT REFERENCES workers(id);
ALTER TABLE runs ADD COLUMN lease_id TEXT;
ALTER TABLE runs ADD COLUMN lease_expires_at TEXT;
PRAGMA user_version = 6;
`;

// Version 7 records the last accepted progress sequence and the one accepted result per remote run.
export const workerReportMigration = `
ALTER TABLE runs ADD COLUMN progress_seq INTEGER NOT NULL DEFAULT 0;
ALTER TABLE runs ADD COLUMN result_id TEXT;
PRAGMA user_version = 7;
`;

// Version 8 records an operator cancel request for a remote run so the worker can stop within the grace period.
export const workerCancelMigration = `
ALTER TABLE runs ADD COLUMN cancel_requested_at TEXT;
PRAGMA user_version = 8;
`;

// Version 9 records an explicit size exception: who allowed one oversized plan revision, when, and which plan run it covers.
export const sizeExceptionMigration = `
ALTER TABLE cards ADD COLUMN size_exception_json TEXT;
PRAGMA user_version = 9;
`;

// Version 10 pins the card scope digest and any approved plan revision/hash on a remote run.
export const workerApprovedPlanMigration = `
ALTER TABLE runs ADD COLUMN approved_plan_run_id TEXT REFERENCES runs(id);
ALTER TABLE runs ADD COLUMN approved_plan_sha256 TEXT;
ALTER TABLE runs ADD COLUMN plan_scope_digest TEXT;
PRAGMA user_version = 10;
`;

// Version 11 persists publishPr intent and whether a remote worker pushed the assigned branch.
export const workerPublishMigration = `
ALTER TABLE runs ADD COLUMN publish_pr INTEGER NOT NULL DEFAULT 0;
ALTER TABLE runs ADD COLUMN branch_pushed INTEGER NOT NULL DEFAULT 0;
PRAGMA user_version = 11;
`;
