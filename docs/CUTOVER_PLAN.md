# Cutover Plan: Single Host to Coordinator Host with Remote Workers

Plan only. Nothing here runs until the pilot gate below passes and the operator starts step 1. Procedures it relies on live in [SELF_HOSTING.md](SELF_HOSTING.md#5-data-backups-restore--rollback); the protocol is in [WORKER_CONTRACT.md](WORKER_CONTRACT.md).

Terms: the **current host** is the Mac that runs the board today. The **coordinator host** is the always-on machine that will run the board, database, GitHub sync, approvals, queue and scheduler. **Workers** are the Macs that run jobs with local credentials and worktrees.

## Pilot gate (must all be true before cutover)

- On the intended worker, confirm each configured CLI can execute a read-only prompt in the same environment the worker process will use. A successful `--version` probe only confirms the binary exists; for example, Codex may pass that probe but fail `codex exec` while initializing its in-process app-server client. Treat that as a host execution blocker and run the pilot from an authorised worker session with its normal sandbox intact.
- `npm run check` passes on the release commit, including the worker test matrix in the contract (competing claims, offline worker, coordinator restart, plan, approval, build, review cycle, both workers offline).
- One real remote run has completed on a worker against a coordinator started with `INFINITE_ARMS_WORKERS_ENABLED=1`, with the board still on the current host. Record the run ID, verification result and critic verdict.
- Logs from that run were read and contain no tokens, credentials or private paths.
- The rollback target is recorded: current release commit SHA and the backup stamp from step 2.

## Steps

1. **Freeze.** Stop the `daemon` and any sync timers on the current host. Confirm no other host runs a scheduler or sync (one scheduler, one sync operator).
2. **Drain.** Let active runs finish or cancel them (`POST /api/runs/:id/cancel`). Stop workers. Confirm `GET /api/runs` has nothing active.
3. **Back up.** Take the SQLite snapshot and `configs` + `data/runs` archive as in SELF_HOSTING section 5. Record the stamp. Copy to encrypted off-host storage.
4. **Restore on the coordinator host.** Follow the restore steps: restore files, remove stale `-wal`/`-shm`, set `product.checkout` paths if the coordinator ever runs local work (workers use their own checkouts), start with the private-network binding and an API token from the secret manager.
5. **Verify the coordinator.** `GET /api/health`, `GET /api/products`, `GET /api/workers`; open the board; compare card and run counts with the pre-cutover numbers.
6. **Start the single scheduler and sync operator** on the coordinator host only. Confirm one sync pass completes and no duplicate GitHub writes appear.
7. **Re-enrol workers.** Existing worker tokens stay valid because their hashes are in the restored database. Revoke and re-enrol any worker whose host or token is in doubt.
8. **Access check for each worker.** From each worker Mac, reach the coordinator over the private network only (no public exposure), authenticate, heartbeat, and confirm `GET /api/workers` shows it online with the expected capabilities and capacity.
9. **Smoke run.** Start one low-risk remote run on each worker in turn. Confirm: pinned to one worker, plan then approval then build then review, redacted progress, result accepted once.
10. **Offline check.** Stop both workers. Confirm the board, approvals, queue and sync still work, and a remote run stays queued rather than running on the coordinator.

## Rollback to the current host

Trigger: any failed check in steps 5 to 10, or data that does not match step 3 counts.

1. Stop workers and the scheduler and sync on the coordinator host. Cancel active remote runs.
2. Back up the coordinator's `data/` and `configs/` (so work done since cutover is not lost).
3. On the current host, restore the latest backup (the step 3 snapshot, or the post-cutover one if board changes must be kept), leave `INFINITE_ARMS_WORKERS_ENABLED` unset, run `npm run infinite-arms -- doctor`, start the local server and scheduler.
4. Re-run steps 5 and 6 checks against the current host. Runs execute locally again with no schema downgrade. If a product's checkout path changed, regenerate and approve a fresh Plan Card before the next build.
5. Keep the coordinator host stopped until the cause is understood.

## Operator rules

- One writer per board: never run two schedulers, two sync operators or two coordinators against copies of the same database.
- Secrets stay in each machine's secret store. Never put worker tokens, the API token or provider credentials in backups, logs, tickets or the repo.
- Record in the ticket: backup stamp, release commit SHA (rollback target), cutover time, and the result of each check.
