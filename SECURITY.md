# Security Policy & Threat Model

Infinite Arms Core is designed to orchestrate AI coding agents against real repositories without surrendering human control over `main`, credentials, or production infrastructure. This document describes our threat model, built-in security boundaries, and how to report vulnerabilities.

## Threat Model & Defenses

### Execution boundaries

Use a trusted checkout and review its scripts, hooks and runner permissions before enabling live mode. Git worktrees isolate source changes but share repository metadata and may link to the checkout's installed dependencies. Run unfamiliar repositories in a disposable environment with restricted permissions. A CLI can access files available to its operating-system user.

The command denylist applies to verification commands launched by Infinite Arms. It cannot constrain every subprocess launched by a runner or repository script. Path checks inspect Git-visible changes. Ignored files and effects outside the worktree are outside those checks.

### 1. Untrusted Issue & Card Bodies (Prompt Injection)

Issues, Trello cards, and Asana tasks may contain text written by external reporters or untrusted collaborators. Infinite Arms Core treats all card titles, descriptions, and comments as **untrusted data**:

- Card content is never interpolated into a shell command. Git, runner CLIs, and verification commands are executed with argument arrays and validated inputs.
- The manifest rejects checkout paths beginning with a dash and default branch names containing whitespace or `..` or beginning with a dash.
- Planner and reviewer phases request read-only mode. The factory checks the worktree before and after each phase. A changed checkout, tracked content or branch stops the run.
- Protected path rules (`rules.protected` with `deny` or `plan_only`) and command denylists (`rules.denyCommands`) are enforced independently of model output before any PR is proposed.

### 2. Allowlisted Approvers on External Boards (Trello & Asana)

When running headless against an external board, moving a card into the `ready` column is a security-sensitive state transition because it authorizes a build run:

- Configure `board.approvers` in your `factory.config.json` with the exact Trello usernames or Asana user emails/GIDs permitted to approve work.
- External board approval is **fail-closed**: cards moved or approved by users outside `board.approvers` are not eligible for automated builds.
- Keep `rules.requirePlanApproval: true` (the default). Approval is bound to the saved Plan Card and its scope. The daemon checks the current plan or retry marker in board history before accepting a new decision. See [board approval and recovery](docs/BOARD_ADAPTERS.md).

### 3. BYO-Runner Subscription Token Isolation

Local CLI runners (`claude`, `codex`, `tfcode`, `cursor`, `antigravity`) operate on untrusted code and prompts. To prevent secret exfiltration across tools:

- Each CLI runner is spawned with a **scrubbed minimal environment** containing only base OS paths (`PATH`, `HOME`, etc.) plus the exact config variables that specific CLI requires.
- Platform and integration credentials (`GITHUB_TOKEN`, `TRELLO_API_KEY`, `TRELLO_API_TOKEN`, `ASANA_ACCESS_TOKEN`, `RESEND_API_KEY`, `INFINITE_ARMS_API_TOKEN`, unrelated cloud keys) are stripped from child runner environments.
- Streamed and persisted run logs strip ANSI/VT control sequences and redact common secret token patterns before writing to SQLite or sending to the UI.
- Never commit `.env` files, personal `configs/*.factory.config.json` files, or API keys.

### 4. Network & Authentication Boundary

Infinite Arms Core is **loopback-only by default**:

- The HTTP server binds to `127.0.0.1:4317` by default and validates both the `Host` header and mutating `Origin` headers against loopback addresses (`127.0.0.1`, `localhost`, `[::1]`).
- Non-loopback exposure requires **both** explicit opt-in (`INFINITE_ARMS_ALLOW_REMOTE=1`) **and** bearer-token authentication (`INFINITE_ARMS_API_TOKEN`, sent as `Authorization: Bearer <token>`).
- In Docker (`compose.yaml`), port publishing is bound to `127.0.0.1:4317:4317` on the host so the container is never exposed on public interfaces by default.
- When self-hosting on a VPS, always terminate TLS at a reverse proxy (Caddy/Nginx) or restrict access to a private VPN (Tailscale/WireGuard). Never expose port `4317` directly to the public internet.

### 5. Draft-PR-Only Delivery Boundary

Infinite Arms Core enforces a hard boundary between automated work and shipped production code:

- Every live build executes in a Git worktree on a new branch. After verification, the branch and tracked files must still match the factory commit. The push names the reviewed commit explicitly.
- Infinite Arms Core **never pushes to `main`**, **never auto-merges**, and **never deploys**.
- Builder and reviewer slots must resolve to **different underlying model vendors** (`canonicalVendor`), preventing a single vendor from silently grading its own patch.
- Open Draft PRs per product are capped by `rules.maxOpenPrs` (default `2`).
- GitHub labels default to `labelPolicy: "read-only"`, preventing unexpected repository metadata mutations.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Instead, report security issues privately using **GitHub Security Advisories** on the repository (`Security` -> `Advisories` -> `Report a vulnerability`). Include:

1. A description of the vulnerability and affected component(s).
2. Minimal reproduction steps or a proof-of-concept.
3. Any suggested mitigation or patch.

We aim to acknowledge reports within 48 hours and coordinate a fix before public disclosure.
