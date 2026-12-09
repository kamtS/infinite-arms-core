# Infinite Arms Core

**Infinite arms. One sign-off.**

Infinite Arms Core is an open-source software factory that wraps any shipped repository with a plain-English Plan Card, an explicit human approval gate, isolated git worktree builds, independent cross-vendor critique, Draft PR delivery, and Resend daily/weekly digests — driven either through its built-in editorial Kanban UI or via **headless plug-in adapters for Trello, Asana, and GitHub Issues**.

## How Infinite Arms Core Differs from Zero-Review Autonomous Factories

Most autonomous coding loops optimize for unattended commits directly into shared branches. Infinite Arms Core is designed around the opposite premise: **high-leverage parallel execution with a strict human sign-off boundary.**

- **Never pushes to `main`.** Every build runs inside an isolated git worktree on a dedicated branch.
- **Never auto-merges.** Every completed build stops at a **Draft Pull Request** with verification logs and an independent critic verdict attached.
- **Never deploys.** Deployment commands (such as `git push`, `npm publish`, cloud CLI deploys) are explicitly blocked by `rules.denyCommands` and protected path globs.
- **Never mutates repository labels by default.** GitHub integration ships with `labelPolicy: "read-only"` so Infinite Arms Core never pollutes your existing issue tracker unless you explicitly opt in.
- **Cross-vendor critique by construction.** The manifest schema rejects configurations where the builder and reviewer resolve to the same underlying model vendor (for example, `claude` and `anthropic`, or `codex` and `openai`).

## Quick Start

Requires **Node.js 22+** and **git**.

```bash
npm install
```

### 1. Zero-token Demo Mode (fastest way to explore)

Starts the API (`http://127.0.0.1:4317`) and editorial Kanban UI (`http://127.0.0.1:4318`) with the simulated demo runner and demo issue feed — zero API keys or tokens required:

```bash
npm run dev:demo
```

### 2. Disposable Local Sandbox Repo

Generate a self-contained local git repository (`data/sandbox-repo`) with a deliberate bug in `src/health.mjs` and a protected zone in `protected/billing.mjs` to test real worktrees, verification commands, critic reviews, and guardrail refusals safely:

```bash
node scripts/create-sandbox.mjs --reset
```

### 3. Live Local Mode (BYO Subscription Runners)

Place a product manifest in `configs/<slug>.factory.config.json` (start from [`examples/nextjs-app.factory.config.json`](examples/nextjs-app.factory.config.json)) and run:

```bash
npm run infinite-arms -- doctor
npm run dev
```

### 4. Headless Mode (Trello, Asana, or GitHub Issues)

Run Infinite Arms Core without the built-in web UI so your team stays in Trello, Asana, or GitHub Issues:

```bash
# Continuous headless polling daemon (syncs boards, posts Plan Cards, runs approved builds)
npm run infinite-arms -- daemon

# Single headless polling pass via CLI (ideal for cron, systemd timers, or CI)
npm run infinite-arms -- daemon --once

# Headless HTTP/SSE API server only (no web UI static assets mounted)
npm run dev:headless
```

## Supported Runtimes

Infinite Arms Core supports bring-your-own local CLI subscriptions (with minimal scrubbed environments per runner) alongside environment-detected API key slots:

| Runtime | Provider ID | Auth Mode | v0.1 Status | Notes |
| --- | --- | --- | --- | --- |
| **Claude Code** | `claude` | Local subscription | Plan, Build, Critique | Read-only phases use `--permission-mode plan` |
| **Codex CLI** | `codex` | Local subscription | Plan, Build, Critique | Read-only phases use OS read-only sandbox |
| **TFCode** | `tfcode` | Local subscription | Plan, Build, Critique | Worktree diff-checked after read-only phases |
| **Cursor** | `cursor` | Local subscription | Plan, Build, Critique | Read-only phases use `--mode plan` |
| **Antigravity** | `antigravity` | Local subscription | Probe / detection slot | Binary discovery ready; execution adapter tracked for v0.2 |
| **Anthropic API** | `anthropic` | `ANTHROPIC_API_KEY` | Key detection slot | Presence detected without storing keys; execution tracked for v0.2 |
| **OpenAI API** | `openai` | `OPENAI_API_KEY` | Key detection slot | Presence detected without storing keys; execution tracked for v0.2 |
| **ToothFairyAI API** | `toothfairy` | `TOOTHFAIRY_API_KEY` | Key detection slot | Presence detected without storing keys; TFCode CLI runs ToothFairy today |
| **OpenRouter API** | `openrouter` | `OPENROUTER_API_KEY` | Key detection slot | Presence detected without storing keys; execution tracked for v0.2 |
| **Demo Runner** | `demo` | None | Simulated Plan, Build, Critique | Zero repo edits; enabled in `FACTORY_MODE=demo` |

## Supported Board Adapters

Use the built-in Kanban UI or plug Infinite Arms Core directly into the board your team already uses:

| Adapter | Config Value | Mode | Required Credentials | Example Config |
| --- | --- | --- | --- | --- |
| **Built-in Kanban UI** | `builtin` | Local UI + SQLite | None | [`scripts/create-sandbox.mjs`](scripts/create-sandbox.mjs) |
| **GitHub Issues** | `github-issues` | UI or Headless | `GITHUB_TOKEN` (optional for demo) | [`examples/nextjs-app.factory.config.json`](examples/nextjs-app.factory.config.json) |
| **Trello** | `trello` | Headless or UI | `TRELLO_API_KEY`, `TRELLO_API_TOKEN` | [`examples/trello-headless.factory.config.json`](examples/trello-headless.factory.config.json) |
| **Asana** | `asana` | Headless or UI | `ASANA_ACCESS_TOKEN` | [`examples/asana-headless.factory.config.json`](examples/asana-headless.factory.config.json) |

See **[docs/BOARD_ADAPTERS.md](docs/BOARD_ADAPTERS.md)** for full Trello, Asana, and GitHub Issues setup instructions, column mapping, and `board.approvers` security configuration.

## Self-Hosting & Deployment

Infinite Arms Core runs locally on a workstation, inside Docker Compose (bound to `127.0.0.1:4317` by default), or headless on a private VPS behind a VPN/reverse proxy with bearer-token authentication.

See **[docs/SELF_HOSTING.md](docs/SELF_HOSTING.md)** for step-by-step deployment guides and Resend digest configuration.

## Security, Contributing & License

- **Security & Threat Model:** See [SECURITY.md](SECURITY.md) for our threat model, approver allowlists, token isolation, loopback/remote auth rules, and vulnerability disclosure process.
- **Contributing:** See [CONTRIBUTING.md](CONTRIBUTING.md) to run `npm run check`, add a new board or runtime adapter, and keep the public repository clean.
- **License:** Released under the [MIT License](LICENSE).
