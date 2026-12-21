# Infinite Arms Core

**Infinite arms. One sign-off.**

Infinite Arms Core turns a request into a plan you can review, then builds the approved change in an isolated Git worktree. Use the built-in Kanban board, GitHub Issues, Trello or Asana. You can run everything locally and opt into draft pull requests and email digests separately.

## From card to draft PR

1. **Generate a plan.** The planner reads the repository and writes a Plan Card. With approval enabled, live work stops here.
2. **Review the plan.** Approval applies to the saved document and card scope. Editing the title, description, kind, paths or board requires a new plan. A failed build requires a new approval before retrying.
3. **Build and check.** Infinite Arms reserves one run per card across the CLI, daemon and server. The builder works on a dedicated branch. The factory checks protected paths, commits the change and runs the matching verification profiles.
4. **Review the change.** A separate provider checks the diff and verification output. The builder and critic must map to different vendors. If no profile matched, the verification artifact says that no checks ran.
5. **Choose delivery.** The default is a local PR preview. With publication enabled and a passing verdict, Infinite Arms pushes the reviewed commit to its factory branch and requests a draft PR. Merging and deployment stay with you.

GitHub labels default to `read-only`. Only use live mode with repositories, verification commands and runners you trust. See the [execution boundaries](SECURITY.md) and [upgrade notes](docs/SELF_HOSTING.md#upgrading-an-existing-installation).

## Quick Start

Requires **Node.js 22.13+**, **npm** and **git**. Draft PR publication also requires authenticated Git and the GitHub CLI (`gh`).

```bash
npm ci
```

### 1. Zero-token Demo Mode (fastest way to explore)

Starts the API (`http://127.0.0.1:4317`) and editorial Kanban UI (`http://127.0.0.1:4318`) with the simulated demo runner and demo issue feed — zero API keys or tokens required:

```bash
npm run dev:demo
```

Open a demo card, choose **Generate plan**, read the artifact and click **Approve plan**. Choose **Start run** to see the simulated diff, verification results, critic verdict and PR preview.

### 2. Disposable Local Sandbox Repo

Generate a self-contained local git repository (`data/sandbox-repo`) with a deliberate bug in `src/health.mjs` and a protected zone in `protected/billing.mjs` to test real worktrees, verification commands, critic reviews, and guardrail refusals safely:

```bash
node scripts/create-sandbox.mjs
cp -n data/sandbox.factory.config.json configs/
```

Use `--reset` only when you want to discard work in the sandbox. Start the server in live mode to use real worktrees and local runners.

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

A live dry run uses real runners, writes to a worktree and can update the configured board. It skips the branch push and draft PR. Use `--demo` for simulated execution. Use `--publish-pr` to request publication. If both delivery flags are present, `--dry-run` wins.

## Supported Runtimes

Infinite Arms Core supports bring-your-own local CLI subscriptions (with minimal scrubbed environments per runner) alongside environment-detected API key slots:

| Runtime | Provider ID | Auth Mode | v0.1 Status | Notes |
| --- | --- | --- | --- | --- |
| **Claude Code** | `claude` | Local subscription | Plan, Build, Critique | Read-only phases use `--permission-mode plan` |
| **Codex CLI** | `codex` | Local subscription | Plan, Build, Critique | Read-only phases use OS read-only sandbox |
| **TFCode** | `tfcode` | Local subscription | Plan, Build, Critique | Worktree diff-checked after read-only phases |
| **Cursor** | `cursor` | Local subscription | Plan, Build, Critique | Read-only phases use `--mode plan` |
| **Antigravity** | `antigravity` | Local subscription | Planning and review only | Requires stream-json input and output, --mode plan and --sandbox. Set FACTORY_ANTIGRAVITY_BIN for agy. |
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

## Drop-In Support Ticket Module

Drop an isolated Shadow DOM support button into any product and route user feedback straight into your connected repository's Issues (or the built-in SQLite queue), with automatic duplicate grouping, Impact × Effort quick-win scoring, and a tunable triage dial.

Open the **Support** drawer in the Infinite Arms UI to tune triage thresholds, fire test tickets, and copy drop-in widget + server relay snippets (Next.js, Express, or Cloudflare Worker). See **[docs/SUPPORT_WIDGET.md](docs/SUPPORT_WIDGET.md)** for full setup and security details.

## Self-Hosting & Deployment

Infinite Arms Core runs locally on a workstation, inside Docker Compose (bound to `127.0.0.1:4317` by default), or headless on a private VPS behind a VPN/reverse proxy with bearer-token authentication.

See **[docs/SELF_HOSTING.md](docs/SELF_HOSTING.md)** for step-by-step deployment guides and Resend digest configuration.

Experimental opt-in remote workers are described in **[docs/WORKER_CONTRACT.md](docs/WORKER_CONTRACT.md)** and [the self-hosting guide](docs/SELF_HOSTING.md). The single-host path remains the default. The staged move to a coordinator host is planned in **[docs/CUTOVER_PLAN.md](docs/CUTOVER_PLAN.md)**.

## Security, Contributing & License

- **Security & Threat Model:** See [SECURITY.md](SECURITY.md) for our threat model, approver allowlists, token isolation, loopback/remote auth rules, and vulnerability disclosure process.
- **Contributing:** See [CONTRIBUTING.md](CONTRIBUTING.md) to run `npm run check`, add a new board or runtime adapter, and keep the public repository clean.
- **License:** Released under the [MIT License](LICENSE).
