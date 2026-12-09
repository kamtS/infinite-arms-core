# Board Adapters

Infinite Arms Core separates **where your team manages work** from **how plans, isolated worktree builds, cross-vendor critiques, and Draft PRs execute**.

You can use the built-in editorial Kanban UI, or run Infinite Arms Core headless (`INFINITE_ARMS_UI=off` or `npm run infinite-arms -- daemon --once`) against **Trello**, **Asana**, or **GitHub Issues**.

## Manifest Configuration (`board`)

Every `factory.config.json` supports a `board` block:

```json
"board": {
  "adapter": "github-issues",
  "externalId": null,
  "columnMap": {
    "intake": "Intake",
    "ready": "Ready",
    "building": "Building",
    "in_review": "In review",
    "done": "Done"
  },
  "approvers": ["founder-handle"],
  "pollIntervalSeconds": 60,
  "autoPlanIntake": false
}
```

| Field | Required | Description |
| --- | --- | --- |
| `adapter` | Yes (default `github-issues`) | One of `"builtin"`, `"github-issues"`, `"trello"`, `"asana"`. |
| `externalId` | Required for `trello` and `asana` | Trello board ID or Asana project GID. Must be `null` or omitted for `builtin` / `github-issues`. |
| `columnMap` | Optional | Maps the 5 canonical columns (`intake`, `ready`, `building`, `in_review`, `done`) to list/section/column names on your external board. |
| `approvers` | Recommended for external boards | Allowlist of handles, usernames, emails, or user GIDs permitted to approve cards for builds. |
| `pollIntervalSeconds` | Optional (`10`–`86400`, default `60`) | Polling interval for headless sync loops. |
| `autoPlanIntake` | Optional (default `false`) | When `true`, new cards in `intake` automatically generate a read-only plain-English Plan Card for human sign-off. |

---

## 1. Built-in Kanban UI (`builtin`)

Best for solo builders or teams that want a local-first editorial Kanban board without an external SaaS tool.

- Stores all cards and runs locally in `data/factory.sqlite`.
- No external board credentials required.
- Start with `npm run dev` (or `npm run dev:demo` for zero-token exploration).

---

## 2. GitHub Issues (`github-issues`)

Default adapter when `board` is omitted. See [`examples/nextjs-app.factory.config.json`](../examples/nextjs-app.factory.config.json).

- **Credentials:** `GITHUB_TOKEN` (fine-grained token scoped to issues + pull requests on the target repo).
- **Label safety:** `github.labelPolicy` defaults to `"read-only"`, so Infinite Arms Core reads issues without creating or mutating repository labels. Opt into `"sync-existing"` or `"manage"` only if you want bidirectional label updates.
- **Sync:** `npm run infinite-arms -- sync <slug>` or trigger sync from the UI/daemon.

---

## 3. Trello Headless Setup (`trello`)

Use Trello as your team's human board while Infinite Arms Core posts plain-English Plan Cards, builds approved cards in isolated worktrees, and posts Draft PR links back onto the Trello card.

Reference config: [`examples/trello-headless.factory.config.json`](../examples/trello-headless.factory.config.json).

### Step 1: Create Trello API Credentials

1. Open the Trello Power-Ups Admin portal and create a Power-Up / API key for your workspace to obtain your **API Key**.
2. Generate a read/write **Token** scoped to the board(s) Infinite Arms Core will operate on.
3. Export both variables in your environment (never commit them):

```bash
export TRELLO_API_KEY="your-trello-api-key"
export TRELLO_API_TOKEN="your-trello-api-token"
```

### Step 2: Find Your Trello Board ID

Open your Trello board in a browser and append `.json` to the URL (or inspect the board short link / full 24-character ID). Put that ID in `board.externalId`.

### Step 3: Map Lists & Set `board.approvers`

Match `board.columnMap` to the exact list names on your Trello board and list every Trello username allowed to approve builds in `board.approvers`:

```json
"board": {
  "adapter": "trello",
  "externalId": "65f1a2b3c4d5e6f708192a3b",
  "columnMap": {
    "intake": "Requests",
    "ready": "Approved",
    "building": "In Progress",
    "in_review": "Ready for Review",
    "done": "Shipped"
  },
  "approvers": ["your_trello_username"],
  "pollIntervalSeconds": 60,
  "autoPlanIntake": true
}
```

### Step 4: Run Headless

```bash
# Single poll pass
npm run infinite-arms -- daemon --once

# Or continuous headless server
npm run dev:headless
```

**Workflow in Trello:**
1. Drop a request into **Requests** (`intake`). If `autoPlanIntake` is `true`, Infinite Arms Core drafts a plain-English Plan Card and posts it as a comment on the card.
2. An allowlisted user in `board.approvers` reviews the Plan Card and moves the card to **Approved** (`ready`).
3. Infinite Arms Core builds in a fresh git worktree, runs your `verify` commands, runs an independent cross-vendor critique, opens a **Draft PR**, comments the link on Trello, and moves the card to **Ready for Review** (`in_review`).

---

## 4. Asana Headless Setup (`asana`)

Use an Asana project as your human board while Infinite Arms Core posts Plan Cards and Draft PR links as Asana task stories.

Reference config: [`examples/asana-headless.factory.config.json`](../examples/asana-headless.factory.config.json).

### Step 1: Create an Asana Personal Access Token

1. Open the Asana Developer Console (`My Settings` -> `Apps` -> `Manage Developer Apps` -> `Personal access tokens`).
2. Create a token dedicated to Infinite Arms Core and export it in your environment:

```bash
export ASANA_ACCESS_TOKEN="your-asana-personal-access-token"
```

### Step 2: Find Your Asana Project GID

Open your project in Asana — the numeric segment in the project URL (`https://app.asana.com/0/<PROJECT_GID>/board`) is your `board.externalId`.

### Step 3: Map Sections & Set `board.approvers`

Match `board.columnMap` to the exact section names in your Asana project and populate `board.approvers` with the Asana user emails or user GIDs authorized to approve builds:

```json
"board": {
  "adapter": "asana",
  "externalId": "1206123456789012",
  "columnMap": {
    "intake": "Inbox",
    "ready": "Approved",
    "building": "Building",
    "in_review": "In Review",
    "done": "Done"
  },
  "approvers": ["owner@example.com"],
  "pollIntervalSeconds": 90,
  "autoPlanIntake": true
}
```

### Step 4: Run Headless

```bash
npm run infinite-arms -- daemon --once
# or
npm run dev:headless
```

---

## Security Checklist for External Boards

- **Always populate `board.approvers`** when connecting Trello or Asana. Never treat arbitrary card movement by unverified workspace guests as build approval.
- **Keep `rules.requirePlanApproval: true`** so every non-trivial change gets a plain-English Plan Card review first.
- **Protect sensitive directories** (`rules.protected`) such as billing, migrations, auth, `.env*`, and `.github/workflows/**`.
- **Keep `rules.maxOpenPrs` small** (for example `2`) so the review queue stays manageable.
