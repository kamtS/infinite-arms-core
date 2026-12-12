# Contributing to Infinite Arms Core

Thank you for contributing to **Infinite Arms Core**. This guide covers the local workflow, verification checks, and extension points for board and runtime adapters.

## Prerequisites

- **Node.js 22.13+** (uses Node's built-in `node:sqlite`)
- **npm** (workspaces)
- **git**

## Local Development

```bash
npm ci

# Run in zero-token demo mode (API on :4317, web UI on :4318)
npm run dev:demo

# Create or reset the disposable local sandbox repo
node scripts/create-sandbox.mjs --reset
```

## Verification Gate

Before opening a pull request, run the full check suite:

```bash
npm run check
```

This runs four steps in order:

1. `npm run typecheck` — TypeScript checks across `shared`, `server`, and `web`.
2. `npm test` — Vitest unit and integration test suites.
3. `npm run build` — Production build for `shared`, `server`, and `web`.
4. `npm run check:public` — Privacy and secret-hygiene audit (`scripts/check-public-clean.mjs`).

## Code map

- `shared/src` defines the manifest, API shapes, board membership, plan scope and active run statuses.
- `server/src/runtime.ts` opens the store and wires the CLI and HTTP server to the same services. `store/schema.ts` holds SQLite initialization and migration SQL.
- `server/src/orchestrator/run.ts` coordinates transitions. `reservation.ts` claims the card, `preflight.ts` checks eligibility, `artifacts.ts` verifies the saved plan, `phases.ts` runs providers and verification, and `delivery.ts` prepares or publishes a draft.
- `server/src/boards/daemon.ts` synchronizes cards and records delivery checkpoints. Trello and Asana translate their histories into the actions used by `boards/approval.ts`.
- `web/src/workspace.ts` owns the product and card snapshot. `card-run.ts` and `run-artifacts.tsx` track the current run and the plan offered for approval.

The lifecycle tests share SQLite between independent orchestrators. The Git tests use disposable repositories, scripted runners and a local bare remote. Neither suite requires an API key.

## Adding a New Board Adapter

1. Add the adapter identifier to `BoardAdapterKind` and `BOARD_ADAPTER_KINDS` in `shared/src/domain.ts`.
2. Update `parseBoardAdapterConfig` in `shared/src/manifest.ts` if the adapter requires `externalId` or specific validation rules.
3. Implement the adapter in `server/src/boards/` and register it in the board adapter registry, ensuring:
   - Card/issue descriptions are treated as untrusted input.
   - `board.approvers` is enforced fail-closed before approving automated builds.
   - API tokens are read strictly from environment variables and never logged.
4. Add an example manifest under `examples/` using fictional organization and project names.
5. Add unit tests under `tests/` and document setup steps in `docs/BOARD_ADAPTERS.md`.

## Adding a New Runtime Adapter

1. Add the provider ID to `ProviderId`, `PROVIDER_IDS`, and `canonicalVendor()` in `shared/src/domain.ts`.
2. Update `isLiveRunner` for providers that can execute jobs. Register the CLI spec or API slot in `server/src/providers/` with:
   - Explicit minimal `envKeys` allowlist (never pass unrelated tokens to child CLIs).
   - Accurate `supportsWrite` and `readOnlyEnforced` metadata.
   - Output sanitization and secret redaction.
3. Add tests under `tests/providers/` and update the supported runtimes table in `README.md`.

## Keeping the Public Tree Clean

- Never commit local `configs/*.factory.config.json` files (they are gitignored).
- Never commit private client names, personal filesystem paths, private repository slugs, or API credentials.
- Use clearly fictional examples (such as `acme-org`, `northstar-org`, `harbour-org`) in docs, examples, and tests.
- Run `npm run check:public` before committing to verify the repository is clean.
- Always refer to the project as **Infinite Arms** or **Infinite Arms Core** in documentation and UI copy.
