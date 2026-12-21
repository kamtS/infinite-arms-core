# Remote Worker Contract (draft)

Status: experimental implementation in Core; this contract also records intended behavior that is still being completed. Remote workers are opt-in. The single-host default does not change.

## Goal

A coordinator keeps the board, database, GitHub sync, approvals, queue and scheduling available. One or more workers run the phases (plan, build, verify, review) on machines that hold the subscriptions, credentials and local git checkouts. The coordinator never holds provider credentials or checkouts for a remote run. Workers never receive board-wide secrets.

Network access stays private (VPN or tailnet). The contract adds authentication on top of that. It does not replace it.

## Roles

| Role | Owns | Never holds |
| --- | --- | --- |
| Coordinator | Cards, runs, events, approvals, artifacts, scheduler, sync, worker registry | Provider credentials, product checkouts for remote runs |
| Worker | Local checkout, isolated worktree, provider CLIs and their credentials | Board tokens, other workers' tokens, approval authority |

Without a registered worker, the coordinator runs everything in-process as today. Remote routing applies only when `workers.enabled` is set and a run's route resolves to a worker.

## Principles

1. **Pull, not push.** Workers dial the coordinator. The coordinator needs no inbound path to a worker, so a sleeping laptop is simply an absent worker.
2. **One run, one worker, one base revision.** A run is pinned at claim time and stays on that worker until it ends.
3. **The coordinator is the only writer of run state.** A worker proposes; the coordinator validates and records.
4. **Approvals stay on the coordinator.** A worker cannot approve a plan, move a card or publish a PR on its own authority. Publishing is a coordinator action on a worker's verified result, using coordinator-held GitHub credentials, or a worker action only when the product config explicitly delegates it.
5. **Redact at the source.** Workers run the same redaction as the coordinator (`sanitizeOutput`) before sending anything. The coordinator redacts again on receipt.
6. **Fail closed.** An unknown, revoked or expired worker gets no work and its late results are rejected.

## Identity and enrolment

- An operator creates an enrolment token on the coordinator. It is single-use, short-lived (default 15 minutes) and stored only as a hash.
- A worker presents the enrolment token with a name, its capabilities and a public key. The coordinator returns a worker ID and a long-lived worker token. The token is shown once and stored only as a hash on the coordinator. The worker keeps it in its local secret store.
- Every worker request carries `Authorization: Bearer <worker token>`. The coordinator compares in constant time, as it does for the API token.
- Tokens are scoped to the worker API. They cannot call board or approval endpoints.
- **Revocation:** an operator revokes a worker. Its token stops working at once. Its in-flight runs are marked `lost` (see Failure handling) and become eligible for requeue. Revocation is audited with who, when and why.
- **Rotation:** an operator can issue a replacement token. The old token works for a short overlap, then stops.

## Capabilities

Sent at enrolment and refreshed on each heartbeat.

```json
{
  "name": "worker-a",
  "protocol": 1,
  "providers": [{ "provider": "claude", "models": ["..."], "ready": true }],
  "roles": ["planner", "builder", "reviewer"],
  "products": [{ "slug": "example", "checkoutPresent": true, "baseRef": "main" }],
  "capacity": { "maxConcurrentRuns": 1, "activeRuns": 0 },
  "host": { "os": "darwin", "cliVersions": { "claude": "x.y.z" } }
}
```

Capability data is advisory for routing and is never trusted for authorisation. `ready` comes from the worker's own `doctor` check.

## Routing

A run is eligible for a worker when all hold:

- the worker is enrolled, not revoked and has a fresh heartbeat;
- it supports the provider for every role the worker will execute in this run;
- it lists the product with a checkout present;
- `activeRuns < maxConcurrentRuns`;
- the route does not require a provider only the coordinator has.

Among eligible workers, prefer the one named in the product config, then the most free capacity, then the longest idle. If none are eligible, the run waits in `queued` (reason `no_worker`) until one is, up to a configurable timeout. If the product allows it, the coordinator may run it locally instead. The default is to wait, never to silently fall back.

## API

All paths are under `/api/worker/v1`. All bodies are JSON. All responses carry `protocol`. A worker whose protocol is unsupported receives `426`.

| Method and path | Purpose |
| --- | --- |
| `POST /enrol` | Exchange an enrolment token for a worker ID and token |
| `POST /heartbeat` | Report liveness, capabilities and active run IDs. Returns revocation and cancellation signals |
| `POST /claim` | Ask for work. Long-polls up to 25 seconds. Returns one assignment or `204` |
| `POST /runs/:id/progress` | Append redacted events and set phase status |
| `POST /runs/:id/artifacts/:name` | Upload a phase artifact (plan, diff stat, verification output, review) |
| `POST /runs/:id/result` | Report the terminal result |
| `GET /runs/:id/control` | Fetch cancellation state if a heartbeat is not due |

### Claim and assignment

`POST /claim` carries the worker ID and a `claimNonce`. The coordinator runs the claim in one database transaction that selects a queued run, checks eligibility, and writes `workerId`, `leaseId`, `leaseExpiresAt` and `claimNonce` on the run. Two workers competing for one run get exactly one winner. The loser receives `204` or a different run.

An assignment contains everything the worker needs and nothing it should not hold:

```json
{
  "runId": "run_...",
  "leaseId": "...",
  "leaseExpiresAt": "2026-01-01T00:00:00Z",
  "mode": "full",
  "dryRun": true,
  "publishPr": false,
  "phases": ["planning", "building", "verifying", "reviewing"],
  "product": { "slug": "example", "baseRef": "main", "baseSha": "<sha>" },
  "card": { "id": "...", "title": "...", "body": "..." },
  "approvedPlan": { "runId": "...", "sha256": "..." },
  "route": { "planner": {}, "builder": {}, "reviewer": {} },
  "rules": { "protected": [], "denyCommands": [], "verify": [] }
}
```

`baseSha` is resolved by the coordinator's view of the product at claim time and pinned. The worker checks out that revision into an isolated worktree. If it cannot, it reports `failed` with `base_unavailable`. It never builds on a different base.

For a build run, the approved plan travels as content plus a hash. The worker verifies the hash. The coordinator rejects a result whose `approvedPlan.sha256` does not match what it approved.

### Leases and heartbeats

- A lease lasts `leaseSeconds` (default 90). Each heartbeat or progress call extends it.
- Workers heartbeat every 20 to 30 seconds while holding a run, and every 60 seconds while idle.
- Every run-scoped call must carry the current `leaseId`. A call with a stale or foreign `leaseId` returns `409 lease_lost`. The worker must stop work, discard its worktree changes unpublished, and not retry.

### Progress

```json
{ "leaseId": "...", "seq": 41, "events": [{ "role": "builder", "stream": "stdout", "text": "...", "at": "..." }], "status": "building" }
```

`seq` is strictly increasing per run. The coordinator ignores a `seq` it has already accepted (idempotent retry) and rejects a gap with `409 seq_gap`, returning the last accepted `seq` so the worker can resend. Text is redacted by the worker and again by the coordinator. Per-event and per-run size limits apply. Overflow is truncated with a marker, never silently dropped.

### Result

```json
{
  "leaseId": "...",
  "status": "pr_ready | planned | failed | blocked",
  "verdict": "PASS | FAIL | null",
  "headSha": "<sha>",
  "baseSha": "<sha>",
  "changed": ["path"],
  "verification": { "commands": [{ "cmd": "...", "exitCode": 0 }] },
  "review": { "provider": "...", "verdict": "PASS" },
  "branchPushed": false,
  "error": null
}
```

The coordinator accepts a result only if all hold: the lease is current, `baseSha` equals the pinned base, the run is still active and not cancelled, and the result `status` is a legal transition from the last recorded phase. It records the result exactly once. A repeat of the same `resultId` returns the stored outcome (idempotent). Anything else returns `409 stale_result` and changes nothing.

## Cancellation

Cancellation is a coordinator decision (operator action or run timeout). It sets `cancelRequested` on the run. Workers learn of it through the heartbeat or progress response, or `GET /runs/:id/control`. On seeing it, the worker aborts the provider process, stops within `cancelGraceSeconds` (default 30), reports `failed` with `cancelled`, and keeps no unreported side effects. If the worker does not confirm in the grace period, the coordinator marks the run `failed`, revokes the lease and ignores any later result.

## Failure handling

| Event | Detection | Outcome |
| --- | --- | --- |
| Worker goes offline mid-run | Lease expires without heartbeat | Run marked `failed` with `worker_lost`. Operator or policy may requeue as a new run. Partial branches are not trusted |
| Worker revoked | Operator action | Same as offline, effective at once. Further calls return `401` |
| Coordinator restarts | Runs and leases are durable in the store | Workers retry with backoff. Valid leases resume. Expired leases follow the offline path |
| Network drop on result | Worker retries the same `resultId` | Exactly-once recording |
| Two claims race | Single transaction on the run row | One winner. The loser sees `204` |
| Stale result after requeue | Lease or `runId` mismatch | `409 stale_result`, ignored |
| No worker available | Routing finds none | Run stays `queued` with reason `no_worker`. The board stays fully usable |
| Both workers offline | As above | Board, approvals, sync and scheduling keep working. Only runs wait |

Requeue never reuses a run ID or a lease. Each attempt is a new run linked to the previous one, so history stays auditable and a late result from the old attempt cannot land on the new one.

## Side effects and ownership

- **One writer per run.** Only the lease holder writes the worktree and branch for that run.
- **Branch names** are fixed by the coordinator at reservation. A worker pushes only that branch, and only when `publishPr` or branch push is delegated for the product.
- **No duplicate external effects.** PR creation, label sync and card moves are coordinator actions keyed by run ID and are idempotent. A repeated publish returns the existing PR.
- **Scheduler and GitHub/board sync** run on the coordinator only. Workers never poll boards.

## Security requirements

- Transport: private network only, plus TLS where the path is not already encrypted end to end.
- Worker tokens are stored hashed, shown once, revocable and scoped to the worker API.
- Credentials never leave a worker. They never appear in assignments, events, artifacts or results. Redaction is applied at both ends. The coordinator rejects an event that matches a secret pattern after redaction by re-redacting and flagging the worker.
- Worktrees live outside the product checkout, as for local runs. `rules.protected` and `rules.denyCommands` are enforced by the worker and re-checked by the coordinator against the reported `changed` list before accepting a result.
- Rate limits on `enrol`, `claim` and failed authentication.
- Audit log of enrol, revoke, rotate, claim, lease loss, cancel and result acceptance or rejection.

## Observability

The board shows per run: worker name, lease state, last heartbeat age and phase. Operators can list workers with status (`online`, `stale`, `revoked`), capacity and the runs each holds.

## Backup, restore and rollback

Operator backup, restore, host-migration, and rollback-to-single-host procedures are documented in [docs/SELF_HOSTING.md](SELF_HOSTING.md#5-data-backups-restore--rollback). The coordinator store contains everything needed to restore: the worker registry (token hashes only), runs, leases, events and artifacts. Workers hold no authoritative coordinator state beyond their local token and worktrees, so restoring the coordinator and re-pointing workers is enough. Rolling back to a single host means stopping remote workers and leaving `INFINITE_ARMS_WORKERS_ENABLED` unset. Existing local-run behaviour is unchanged.

## Test matrix the implementation must pass

1. Two workers claim one queued run. Exactly one wins.
2. A worker goes offline mid-run. The lease expires and the run fails with `worker_lost`.
3. The coordinator restarts mid-run. A valid lease resumes. An expired lease fails the run.
4. A revoked worker's heartbeat, progress and result calls are all rejected.
5. Cancellation reaches the worker and the run ends `failed` as `cancelled`.
6. A result carrying a stale lease, a wrong base or a replayed `resultId` changes nothing, or is idempotent where specified.
7. Both workers offline: board reads and writes, approvals and sync work. Runs queue with reason `no_worker`.
8. A full plan, approval, build and review cycle completes through a worker.
9. Logs and artifacts contain no secrets seeded in the worker environment.

## Decisions on the original open questions

Settled 2026-12-22 (ORP-2026-756) from what the implementation does.

1. **Branch push:** the worker pushes the coordinator-assigned branch itself, using the checkout's git credentials. The coordinator never holds the worker's GitHub credentials.
2. **Local fallback:** none. With no eligible worker a remote run waits and the board shows `no_worker` or `workers_busy`. The coordinator never runs a remote-marked run itself.
3. **Artifacts:** the worker redacts each artifact and truncates it to 180,000 bytes (`MAX_ARTIFACT_BYTES` in `server/src/worker/agent.ts`) before upload. The coordinator stores artifacts with the run in its own data directory, so backups cover them.
