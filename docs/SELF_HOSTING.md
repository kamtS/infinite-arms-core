# Self-Hosting Infinite Arms Core

Infinite Arms Core is designed to run wherever your repositories and coding runners live — locally on a workstation using your existing CLI subscriptions, inside Docker Compose, or headless on a private VPS behind a VPN or TLS reverse proxy.

## 1. Local Mac / Workstation (BYO Subscription Runners)

Running locally is the recommended starting point when using bring-your-own subscription CLIs (`claude`, `codex`, `tfcode`, `cursor`, `antigravity`).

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
node scripts/create-sandbox.mjs --reset
```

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

## 2. Docker Compose (Self-Hosted Container)

The included [`Dockerfile`](../Dockerfile) builds `shared`, `server`, and `web` in a multi-stage `node:22-bookworm-slim` image, runs as the non-root `node` user, and checks `http://127.0.0.1:4317/api/health`.

### Launch with loopback-only binding

1. Put your manifests in `./configs/*.factory.config.json`.
2. Create a local `.env` file (never commit it) with any needed credentials:

```bash
# Example .env for Docker Compose
FACTORY_MODE=live
INFINITE_ARMS_UI=on
INFINITE_ARMS_ALLOW_REMOTE=1
INFINITE_ARMS_API_TOKEN=replace-with-a-long-random-secret
GITHUB_TOKEN=
```

3. Start the container:

```bash
docker compose up -d --build
```

`compose.yaml` binds `127.0.0.1:4317:4317` on the host, persists SQLite and run artifacts in `./data:/app/data`, and mounts `./configs:/app/configs:ro` read-only.

> **Mounting local checkouts:** If the container will run builds against repositories on the host, mount those checkouts into the container at the same path referenced by `product.checkout` in your manifest (or update `product.checkout` to the container mount path).

### Headless Docker Mode

To run Infinite Arms Core strictly as a background worker for Trello, Asana, or GitHub Issues without serving the web UI:

```bash
INFINITE_ARMS_UI=off docker compose up -d --build
```

## 3. Private VPS with VPN or TLS Reverse Proxy + Bearer Token

Never expose port `4317` directly to the public internet.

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

### Headless Scheduled Polling (Cron / systemd)

If you prefer one-shot polling instead of a persistent server, run the daemon CLI on a schedule:

```bash
npm run infinite-arms -- daemon --once
```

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

## 5. Data & Backups

All runtime state lives under `./data`:

- `data/factory.sqlite` — products, cards, run history, activity log, digest outbox
- `data/runs/<runId>/` — Plan Cards, diffs, verification logs, critic verdicts, PR previews

Back up `configs/*.factory.config.json` and `data/factory.sqlite` regularly. Never commit `data/` or `configs/*.factory.config.json` to version control.
