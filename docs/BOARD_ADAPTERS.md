# Board Adapters

Infinite Arms Core separates **where your team manages work** from **how plans, isolated worktree builds, cross-vendor critiques, and Draft PRs execute**.

Run `npm run infinite-arms -- daemon` to poll **Trello**, **Asana**, or **GitHub Issues** continuously. Add `--once` for a single poll. The separate `npm run dev:headless` command serves the HTTP API without the Kanban UI.

The daemon runs verification and review locally by default. Add `--publish-pr` to let a passing build push its branch and open a Draft PR. Either mode can post comments and move cards on the configured board.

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
| `approvers` | Required for unattended Trello and Asana builds | Trello usernames or Asana email addresses and user GIDs permitted to approve builds. |
| `pollIntervalSeconds` | Optional (`10`–`86400`, default `60`) | Polling interval for headless sync loops. |
| `autoPlanIntake` | Optional (default `false`) | Generates read-only plans for Intake cards. On Trello and Asana this also posts pending Intake plan summaries, including plans generated manually. |

---

## 1. Built-in Kanban UI (`builtin`)

Best for solo builders or teams that want a local-first editorial Kanban board without an external SaaS tool.

- Stores all cards and runs locally in `data/factory.sqlite`.
- No external board credentials required.
- Start with `npm run dev` (or `npm run dev:demo` for zero-token exploration).

---

## 2. GitHub Issues (`github-issues`)

Default adapter when `board` is omitted. See [`examples/nextjs-app.factory.config.json`](../examples/nextjs-app.factory.config.json).

- **Authenticate** with a `GITHUB_TOKEN` scoped to issues and pull requests on the target repo, or use your local `gh` session.
- **Label writes** are disabled by default. Set `github.labelPolicy` to `"sync-existing"` to add existing labels, or `"manage"` to also create missing labels under the configured prefix.
- **Sync** issues with `npm run infinite-arms -- sync <slug>` or trigger sync from the UI or daemon. The initial import uses configured label mappings, then common scoped labels. Later syncs preserve local columns. Closing an issue clears its local plan approval and removes it from daemon processing.
- **Approve** GitHub issue plans in the local UI. Moving a GitHub label alone cannot authorize a build.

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

# Or poll continuously
npm run infinite-arms -- daemon
```

**Workflow in Trello:**
1. Drop a request into **Requests** (`intake`). If `autoPlanIntake` is `true`, Infinite Arms Core drafts a plain-English Plan Card and posts it as a comment on the card.
2. An allowlisted user in `board.approvers` reviews the Plan Card and moves the card to **Approved** (`ready`).
3. Infinite Arms Core builds in a fresh git worktree, runs your `verify` commands and requests an independent cross-vendor critique. A passing build moves to **Ready for Review** (`in_review`). The result comment includes a Draft PR link when publishing succeeds.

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
npm run infinite-arms -- daemon
```

---

## Approvals and retries on Trello and Asana

With `requirePlanApproval: true`, enable `autoPlanIntake` and start in Intake. Wait for the daemon to post the Plan Card. An allowlisted user can move the card to Ready or enter `/approve` in a comment while the card is in Ready. Each new move supersedes earlier approval actions. The daemon checks the plan identifier in the board history against its local record. If the marker is missing, including when it falls outside Trello's 25 most recent relevant actions, generate a fresh plan.

- **After a request changes**, move it to Intake so the daemon can generate a new plan.
- **After a failed or blocked plan**, polling skips the unchanged request. Correct the underlying problem and run `npm run infinite-arms -- plan <cardId>` while the card is in Intake. The next poll posts the new pending plan. Editing the request also allows another automatic attempt.
- **After a failed or blocked build**, review the result comment. If the plan is still current, an allowlisted user can retry with a new `/approve` comment in Ready. A previous approval cannot trigger repeated builds.
- **If a plan lacks a Plain-English Summary**, it stays local. Generate a new Plan Card with the expected heading before approving.
- **After a delivery error**, the daemon retries posting the plan or result on a later poll. It remembers successful moves separately so a failed result comment does not move the same card again.

## Security Checklist for External Boards

- **Always populate `board.approvers`** when connecting Trello or Asana. Never treat arbitrary card movement by unverified workspace guests as build approval.
- **Keep `rules.requirePlanApproval: true`** so every non-trivial change gets a plain-English Plan Card review first.
- **Protect sensitive directories** (`rules.protected`) such as billing, migrations, auth, `.env*`, and `.github/workflows/**`.
- **Keep `rules.maxOpenPrs` small** (for example `2`) so the review queue stays manageable.
