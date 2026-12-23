# Self-Hosting Infinite Arms Core

Infinite Arms Core is designed to run wherever your repositories and coding runners live — locally on a workstation using your existing CLI subscriptions, inside Docker Compose, or headless on a private VPS behind a VPN or TLS reverse proxy.

## Upgrading an existing installation

Stop the server and any polling daemons before upgrading. Back up the configs and data directory, including any custom database or artifact paths. Upgrade the CLI, API and daemon together.

On first launch the store migrates to schema version 2. It preserves cards, activity, run history and artifacts. Older pending and approved plans lack a verifiable link to a specific document. The migration clears those flags once. Generate and approve a fresh Plan Card before the next gated build.

Clients approving a card can send the `planRunId` they displayed alongside `planApproval: "approved"`. The API returns a conflict if that plan has been replaced. The server also verifies the saved plan against the card and repository before starting the builder.

## 1. Local Mac / Workstation (BYO Subscription Runners)

Running locally is the recommended starting point when using bring-your-own subscription CLIs (`claude`, `codex`, `tfcode`, `cursor`).

### Setup

```bash
git clone https://github.com/kamtS/infinite-arms-core.git
cd infinite-arms-core
npm install
```

Check which local CLIs and API key slots are available:

```bash
npm run infinite-arms -- doctor
```

### Try it safely with Demo Mode or the Local Sandbox

```bash
# Zero-token demo mode (API on 127.0.0.1:4317, UI on 127.0.0.1:4318)
npm run dev:demo

# Create a disposable local git repo in data/sandbox-repo + data/sandbox.factory.config.json
node scripts/create-sandbox.mjs
```

The CLI flag `--demo` and the server setting `FACTORY_MODE=demo` use the same demo database. They load existing products or the bundled examples when `configs/` is empty. Product changes made in demo mode go to `data/demo-configs/`. A demo copy takes precedence over a live config with the same slug until you move that copy aside. Demo digests stay local, even when Resend credentials are available.

To try live worktrees against the disposable sandbox, copy `data/sandbox.factory.config.json` into `configs/` and restart in live mode.

### Wrap a real local repository

1. Copy an example manifest from `examples/` into `configs/<slug>.factory.config.json` (gitignored by default).
2. Set `product.checkout` to the absolute path of your local git clone.
3. Configure `rules.protected`, `rules.denyCommands`, `verify`, and `route` (ensuring `builder` and `reviewer` use different underlying vendors).
4. Start Infinite Arms Core:

```bash
# Built-in editorial Kanban UI + API (loopback only)
npm run dev

# Or headless server only (no web UI)
npm run dev:headless
```

The UI preserves the filename of an existing product config when saving edits. If you change a config on disk while the server is running, restart the server before editing that product through the UI.

## 2. Docker Compose (Self-Hosted Container)

The included [`Dockerfile`](../Dockerfile) builds `shared`, `server`, and `web` in a multi-stage `node:22-bookworm-slim` image, runs as the non-root `node` user, and checks `http://127.0.0.1:4317/api/health`.

The image includes the demo products, Git, and the compiled API, CLI and web app. Supply your own runner binaries and authentication for real local builds (local draft PR publishing also needs `gh`). In remote-worker coordinator mode, the container needs no local provider CLIs or product checkouts and opens draft PRs through the GitHub API using `GITHUB_TOKEN`.

### Launch with loopback-only binding

1. Put your manifests in `./configs/*.factory.config.json`.
2. Create a local `.env` file (never commit it) with any needed credentials:

```bash
# Example .env for Docker Compose
FACTORY_MODE=live
INFINITE_ARMS_UI=on
INFINITE_ARMS_ALLOW_REMOTE=1
INFINITE_ARMS_API_TOKEN=replace-with-a-long-random-secret
# Optional: set behind a reverse proxy (hop count or trusted CIDR/loopback)
INFINITE_ARMS_TRUST_PROXY=
# Optional: set to 1 to run as a remote-worker coordinator
INFINITE_ARMS_WORKERS_ENABLED=
INFINITE_ARMS_WORKER_QUEUE_TIMEOUT_MS=0
GITHUB_TOKEN=
```

3. Start the container:

```bash
docker compose up -d --build
```

`compose.yaml` binds `127.0.0.1:4317:4317` on the host, persists SQLite and run artifacts in `./data:/app/data`, and mounts `./configs:/app/configs:ro` read-only.

With the default read-only config mount, edit live manifests on the host and restart the container. Live product, board and default route changes through the UI require write access to the config directory.

> **Mounting local checkouts:** If the container will run builds against repositories on the host, mount those checkouts into the container at the same path referenced by `product.checkout` in your manifest (or update `product.checkout` to the container mount path).

### Headless Docker Mode

To serve the API without the web UI, run

```bash
INFINITE_ARMS_UI=off docker compose up -d --build
```

This setting only controls static assets. Run the board sync or daemon separately for continuous polling (inside the built container, invoke the compiled CLI directly because `tsx` is omitted from the production image):

```bash
docker compose exec infinite-arms node server/dist/cli.js sync <product-slug>
# or one-shot polling pass:
docker compose exec infinite-arms node server/dist/cli.js daemon --once
```

## 3. Private VPS with VPN or TLS Reverse Proxy + Bearer Token

Never expose port `4317` directly to the public internet.

Setting `INFINITE_ARMS_ALLOW_REMOTE=1` requires a bearer token even when the server binds to loopback behind a proxy. The token must contain at least 24 characters with no whitespace. Static assets and the health check remain public. The web UI prompts for the token and keeps it in memory for the current page. API clients must include the token on every other request, including event streams.

Behind a reverse proxy, set `INFINITE_ARMS_TRUST_PROXY` to the number of proxy hops (for example `1`) or to proxy addresses (`loopback`, or a CIDR list) so per-client rate limits use the real client address from `X-Forwarded-For`. Leave it unset when no proxy is in front; `true` is rejected because it would trust any client-supplied header.

### Option A: Private VPN (Tailscale / WireGuard)

1. Keep Infinite Arms Core bound to `127.0.0.1:4317` or your private VPN interface only.
2. When accessing from another device over your VPN, set:
   - `INFINITE_ARMS_ALLOW_REMOTE=1`
   - `INFINITE_ARMS_API_TOKEN=<high-entropy random token>` (generate with `openssl rand -hex 32`)
3. Send `Authorization: Bearer <token>` on API requests.

### Option B: TLS Reverse Proxy (Caddy example)

Keep `compose.yaml` publishing only `127.0.0.1:4317:4317`, then terminate TLS in front of it:

```caddyfile
factory.internal.example.com {
    reverse_proxy 127.0.0.1:4317
}
```

Ensure both `INFINITE_ARMS_ALLOW_REMOTE=1` and a strong `INFINITE_ARMS_API_TOKEN` are set in the Infinite Arms Core environment before accepting forwarded remote traffic.

### Experimental worker identity

Set `INFINITE_ARMS_WORKERS_ENABLED=1` to enable the remote worker API (`/api/worker/v1/*` and `/api/workers/*`). Runs execute locally unless a run is started with `{ "remote": true }` (`POST /api/cards/:id/runs`), which queues it for an enrolled worker to claim and is rejected with `workers_disabled` when workers are off. Claims match a worker's reported product checkout, free capacity, required roles, and ready providers (including configured models when listed), and deliver the card, execution rules, `publishPr` flag, and any approved plan content with its SHA-256 hash. Workers upload redacted phase artifacts (`plan`, `diff`, `verification`, `verdict`, `pr_preview` via `POST /api/worker/v1/runs/:id/artifacts/:name`), check cancellation (`GET /api/worker/v1/runs/:id/control` or heartbeats), push only the coordinator-assigned branch using their local git credentials when `publishPr: true` and `dryRun: false` after `VERDICT: PASS`, and report one terminal result (`branchPushed`, `headSha`, `changed`, `approvedPlanSha256`) re-checked by the coordinator. On accepted `pr_ready`, the coordinator moves the card to `in_review`, syncs labels, and idempotently opens a Draft PR when the branch was pushed. The coordinator never falls back to running a remote run itself. `server/src/worker/client.ts` is the worker-side protocol 1 client (enrol, heartbeat, claim, control, artifacts, progress, result) and redacts everything it sends; `server/src/worker/agent.ts` is the worker agent loop (`buildWorkerCapabilities`, `executeAssignment`, `createWorkerAgent`) that executes claimed runs in isolated local worktrees with local providers and verification, discarding worktrees on cancellation or lease loss. Keep the coordinator on the private network.

`INFINITE_ARMS_WORKER_QUEUE_TIMEOUT_MS` optionally limits how long a remote run can wait unclaimed. Set a positive number of milliseconds to fail an overdue run as `worker_queue_timeout`; the default `0` waits until a worker claims or an operator cancels it. A claimed run is governed by its lease instead.

An operator with the board API token creates a single-use 15-minute enrolment token with `POST /api/workers/enrolments`. The worker exchanges it at `POST /api/worker/v1/enrol` with its name and protocol 1 capabilities, then uses the returned worker token for `POST /api/worker/v1/heartbeat`. `GET /api/workers` lists workers without tokens alongside computed `status` (`online`, `stale`, `revoked`), `lastHeartbeatAgeSeconds`, `capacity`, and `activeRuns`; `GET /api/runs/:id` and the card drawer include per-run worker name, lease state, heartbeat age, and wait reason (`no_worker` or `workers_busy`) for remote runs. When `INFINITE_ARMS_WORKERS_ENABLED=1`, the web UI shows a **Run on remote worker** option in the card drawer (automatically selected when the coordinator has no local checkout) and lists enrolled remote workers with a **Revoke** action in the Runtimes drawer. `POST /api/workers/:id/revoke` invalidates a worker token. Worker enrolment, per-worker claims, and failed worker authentication are rate-limited (`429 rate_limited` with `Retry-After`). Store each issued token in a local secret store; responses show tokens once, while the database stores only their hashes. The board API token cannot authenticate worker calls, and a worker token cannot authenticate board calls.

On each worker machine, place a local product manifest in `configs/` with its own `product.checkout` path and signed-in CLI providers. Start the long-lived worker with `npm run worker` after setting `INFINITE_ARMS_COORDINATOR_URL`, `INFINITE_ARMS_WORKER_ID`, and `INFINITE_ARMS_WORKER_TOKEN` from that machine's secret store. The worker loads local product checkouts and providers only; it does not open the coordinator database. Stop it with SIGINT or SIGTERM to cancel and clean up in-flight worktrees. Keep the coordinator URL reachable only through the private network.

### Headless Scheduled Polling (Cron / systemd)

If you prefer one-shot polling instead of a persistent server, run the daemon CLI on a schedule:

```bash
npm run infinite-arms -- daemon --once
```

Both `run` and `daemon` default to a dry run. Use `--publish-pr` to request a Draft PR. If both flags are present, `--dry-run` takes precedence. A dry run still executes configured runners and checks, and the daemon can still sync and update the board. Use `--demo` for simulated runs.

The API follows events from CLI and daemon runs when all processes share the same database. Cancel a run in the process that started it.

## 4. Resend Daily & Weekly Digests

Configure `digest` in your product manifest (`cadences`, valid IANA `timezone`, `toEnv`, `fromEnv`, `replyToEnv`) and set the matching environment variables:

```bash
RESEND_API_KEY=...
MAIL_FROM="Infinite Arms <factory@example.com>"
FACTORY_DIGEST_TO="owner@example.com"
```

Preview a digest locally without sending email:

```bash
npm run infinite-arms -- digest <product-slug> --cadence daily --out /tmp/digest.html
```

## 5. Data, Backups, Restore & Rollback

All authoritative coordinator state lives under `./data` and `./configs`:

- `data/factory.sqlite` — live products, cards, run history, worker registry (token hashes only), leases, activity log, digest outbox
- `data/factory.demo.sqlite` and `data/demo-configs/` — demo state and product changes
- `data/runs/<runId>/` — Plan Cards, diffs, verification logs, critic verdicts, PR previews
- `configs/*.factory.config.json` — product manifests (never commit these or `data/`)

If you set `FACTORY_DB` explicitly, it overrides the default database path. Use distinct paths for live and demo processes. Remote workers hold no authoritative board state — only their local product checkouts, ephemeral worktrees, and worker credentials in that machine's secret store.

### Backup

1. Pause any scheduled `daemon` job and stop the coordinator server (or run an online SQLite backup if you keep the server running):

```bash
BACKUP_DIR="../infinite-arms-backups"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$BACKUP_DIR"

# Consistent SQLite snapshot without stopping the coordinator
sqlite3 data/factory.sqlite ".backup '${BACKUP_DIR}/factory-${STAMP}.sqlite'"

# Archive configs and run artifacts alongside the SQLite snapshot
tar -czf "${BACKUP_DIR}/infinite-arms-state-${STAMP}.tar.gz" \
  configs data/runs
```

2. Store the backup archive and database snapshot in encrypted off-host storage. Keep bearer tokens and worker tokens in your secret manager rather than inside the backup archive.

### Restore (Coordinator Recovery or Host Migration)

1. Stop any running coordinator process and disable scheduled `daemon` / sync timers on the old host so only **one** coordinator and **one** scheduler/sync operator ever write to the board.
2. Restore `configs/*.factory.config.json`, `data/factory.sqlite` (remove stale `-wal` / `-shm` sidecar files from an older copy before replacing the database), and `data/runs/` onto the target host.
3. Start the coordinator with the same private network binding (`INFINITE_ARMS_ALLOW_REMOTE=1`, `INFINITE_ARMS_API_TOKEN`, and `INFINITE_ARMS_WORKERS_ENABLED=1` when using remote workers).
4. Verify coordinator health and restored state:
   - `GET /api/health` returns `{ "ok": true, "mode": "live" }`.
   - `GET /api/products` and `GET /api/workers` return the expected products and enrolled workers.
5. **In-flight leases across restart or restore:** On startup, the coordinator automatically sweeps any remote run whose lease expired during downtime to `failed` (`worker_lost`). Valid leases resume seamlessly as workers reconnect and retry; failed runs require explicit human review/re-approval before requeuing as a new run ID.
6. Point each worker's `INFINITE_ARMS_COORDINATOR_URL` at the restored coordinator over the private network. Existing worker tokens continue working because their hashes live in `data/factory.sqlite`; if a host was compromised or rotated, revoke the old worker via `POST /api/workers/:id/revoke` and enrol a fresh token.

### Rollback to Single-Host Mode

If a remote-worker pilot or migration needs to be rolled back to a single workstation:

1. Drain active remote runs (wait for them to finish or cancel them with `POST /api/runs/:id/cancel`) and stop every remote worker process (`SIGINT`/`SIGTERM`, which cleans up in-flight worktrees).
2. Back up the coordinator's `data/factory.sqlite`, `data/runs/`, and `configs/` before stopping the remote coordinator.
3. On the single-host workstation, restore `data/factory.sqlite` and `data/runs/`, ensure `configs/*.factory.config.json` point `product.checkout` to that machine's local clones, and confirm local CLI runners are signed in (`npm run infinite-arms -- doctor`).
4. Leave `INFINITE_ARMS_WORKERS_ENABLED` unset (or `0`) and start the local server (`npm run dev` or `npm run dev:headless`). All cards, plans, run history, and artifacts remain intact, and runs execute locally again with zero schema downgrade required. If a product's `product.checkout` path changed between hosts, generate and approve a fresh Plan Card before the next gated build (plan digests bind to the configured checkout path).
