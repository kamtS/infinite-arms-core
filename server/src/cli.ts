#!/usr/bin/env node
/**
 * Infinite Arms CLI. Infinite arms. One sign-off.
 * Usage: npm run infinite-arms -- <command> [args]
 *
 *   doctor                                   Runners, API key slots and product configs
 *   sync <slug>                              Pull cards from the product's board adapter
 *   board <slug> [--board <id>]              Terminal Kanban summary
 *   plan <cardId> [--provider <p>]           Draft a plain-English Plan Card
 *   run <cardId> [--mode plan|build|full] [--dry-run] [--publish-pr]
 *   digest <slug> [--cadence daily|weekly] [--out <file.html>]
 *   daemon [--once] [--product <slug>] [--dry-run] [--publish-pr]
 *                                            Headless board loop: sync, plan, build approved cards
 *
 * Global: --demo forces demo mode (same as FACTORY_MODE=demo).
 */
import { existsSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  COLUMN_IDS,
  PROVIDER_IDS,
  type Card,
  type ColumnId,
  type FactoryManifest,
  type ProviderId,
  type Run,
  type RunMode
} from "@infinite-arms/shared";
import { createBoardAdapter, runDaemonTick, startDaemon } from "./boards/index.js";
import { deliveryOptions, parseCliArgs, UsageError, type Flags } from "./cli-options.js";
import type { FactoryStore, RunEventRecord } from "./contracts.js";
import { ARTIFACT_FILES, OrchestratorError } from "./orchestrator/run.js";
import { openRuntime } from "./runtime.js";
import { redactTokens } from "./store/redact.js";

const USAGE = `Infinite Arms CLI · Infinite arms. One sign-off.

  npm run infinite-arms -- doctor
  npm run infinite-arms -- sync <slug>
  npm run infinite-arms -- board <slug> [--board <id>]
  npm run infinite-arms -- plan <cardId> [--provider <id>]
  npm run infinite-arms -- run <cardId> [--mode plan|build|full] [--dry-run] [--publish-pr]
  npm run infinite-arms -- digest <slug> [--cadence daily|weekly] [--out <file.html>]
  npm run infinite-arms -- daemon [--once] [--product <slug>] [--dry-run] [--publish-pr]

  --demo   use the simulated runner and demo GitHub (or set FACTORY_MODE=demo)
`;

// ---------- formatting ----------
const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code: string) => (s: string) => (useColor ? `\u001b[${code}m${s}\u001b[0m` : s);
const bold = paint("1");
const dim = paint("2");
const green = paint("32");
const red = paint("31");
const yellow = paint("33");
const cyan = paint("36");

function cardTitle(card: Card): string {
  return redactTokens(card.title).replace(/[\u0000-\u001f\u007f]/g, " ");
}

function pad(s: string, n: number): string {
  return s.length >= n ? s.slice(0, n) : s + " ".repeat(n - s.length);
}

const COLUMN_LABELS: Record<ColumnId, string> = {
  intake: "Intake",
  ready: "Ready",
  building: "Building",
  in_review: "In review",
  done: "Done"
};

function statusColor(status: string): (s: string) => string {
  if (status === "pr_ready" || status === "planned") return green;
  if (status === "blocked") return yellow;
  if (status === "failed") return red;
  return cyan;
}

type Ctx = ReturnType<typeof openRuntime>;

function requireManifest(ctx: Ctx, slug: string | undefined): FactoryManifest {
  if (!slug) throw new UsageError("Missing product slug.");
  const manifest = ctx.store.getProduct(slug)?.manifest ?? ctx.manifests.find((m) => m.product.slug === slug);
  if (!manifest) {
    const known = ctx.manifests.map((m) => m.product.slug).join(", ") || "(none)";
    throw new UsageError(`Unknown product "${slug}". Known: ${known}`);
  }
  return manifest;
}

function requireCard(store: FactoryStore, cardId: string | undefined): Card {
  if (!cardId) throw new UsageError("Missing card id.");
  const card = store.getCard(cardId);
  if (!card) throw new UsageError(`Card "${cardId}" not found. Use \`board <slug>\` to list cards.`);
  return card;
}

// ---------- commands ----------
function doctor(ctx: Ctx): number {
  console.log(bold(`Infinite Arms · ${ctx.mode} mode`) + dim("  Infinite arms. One sign-off."));
  console.log("");
  const rows = ctx.providers.discover();
  console.log(bold("Local runners"));
  for (const p of rows.filter((r) => r.kind === "cli")) {
    const state = p.state === "ready" ? green("ready  ") : dim("missing");
    const flags = [p.supportsWrite ? "write" : "no-write", p.readOnlyEnforced ? "ro-enforced" : "ro-policy-only"].join(", ");
    console.log(`  ${state}  ${pad(p.label, 14)} ${dim(`[${flags}]`)}  ${p.detail}`);
  }
  console.log("");
  console.log(bold("API key slots") + dim(" (presence only)"));
  for (const p of rows.filter((r) => r.kind === "api")) {
    const state = p.state === "ready" ? green("set    ") : dim("not set");
    console.log(`  ${state}  ${pad(p.label, 16)} ${p.detail}`);
  }
  const demo = rows.find((r) => r.kind === "demo");
  if (demo) console.log(`\n  ${green("ready  ")}  ${pad(demo.label, 14)} ${demo.detail}`);
  console.log("");
  console.log(bold("Products"));
  if (ctx.manifests.length === 0) console.log(dim("  (no configs in configs/)"));
  if (ctx.source === "examples") console.log(dim("  (no configs in configs/; showing bundled examples in demo mode)"));
  for (const m of ctx.manifests) {
    const checkout = existsSync(m.product.checkout) ? green("checkout ok") : yellow("checkout missing");
    const r = m.route;
    console.log(`  ${bold(pad(m.product.slug, 16))} ${m.product.name} · ${m.product.repo} · board: ${m.board.adapter} · ${checkout}`);
    console.log(
      dim(
        `    labels: ${m.github.labelPolicy} · max open PRs: ${m.rules.maxOpenPrs} · plan approval: ${m.rules.requirePlanApproval ? "required" : "off"} · route: ${r.planner.provider} → ${r.builder.provider} → ${r.reviewer.provider}`
      )
    );
  }
  return 0;
}

async function sync(ctx: Ctx, slug: string | undefined): Promise<number> {
  const manifest = requireManifest(ctx, slug);
  console.log(`Syncing ${manifest.product.name} from its ${manifest.board.adapter} board…`);
  const res = await createBoardAdapter(manifest, ctx).syncCards(manifest);
  console.log(
    `${green("✓")} ${res.totalOpenIssues} open card(s) · ${res.imported} imported · ${res.updated} updated · source: ${res.source} · ${res.syncedAt}`
  );
  return 0;
}

function board(ctx: Ctx, slug: string | undefined, boardId: string | undefined): number {
  const manifest = requireManifest(ctx, slug);
  const boards = ctx.store.listBoards(manifest.product.slug);
  const selected = boardId ?? "global";
  const def = boards.find((b) => b.id === selected);
  if (!def) {
    throw new UsageError(`Unknown board "${selected}". Boards: ${boards.map((b) => b.id).join(", ")}`);
  }
  const cards = ctx.store.listCards(manifest.product.slug, selected === "global" ? undefined : selected);
  console.log(bold(`${manifest.product.name} · ${def.name}`) + dim(`  (${cards.length} card${cards.length === 1 ? "" : "s"})`));
  if (cards.length === 0) {
    console.log(dim(`  No cards yet. Try: npm run infinite-arms -- sync ${manifest.product.slug}`));
    return 0;
  }
  const prioRank = { high: 0, medium: 1, low: 2, none: 3 } as const;
  for (const column of COLUMN_IDS) {
    const inCol = cards
      .filter((c) => c.column === column)
      .sort((a, b) => prioRank[a.priority] - prioRank[b.priority] || b.updatedAt.localeCompare(a.updatedAt));
    console.log("");
    console.log(`${bold(COLUMN_LABELS[column])} ${dim(`(${inCol.length})`)}`);
    for (const c of inCol.slice(0, 25)) {
      const issue = c.issue ? `#${c.issue.number}` : "—";
      const prio = c.priority === "none" ? "    " : pad(c.priority.slice(0, 4), 4);
      const run = c.latestRunStatus ? statusColor(c.latestRunStatus)(` [${c.latestRunStatus}${c.latestVerdict ? ` ${c.latestVerdict}` : ""}]`) : "";
      const plan = c.planApproval === "pending" ? yellow(" plan?") : c.planApproval === "approved" ? green(" plan✓") : "";
      console.log(`  ${dim(prio)} ${pad(issue, 6)} ${cardTitle(c)}${run}${plan}  ${dim(c.id)}`);
    }
    if (inCol.length > 25) console.log(dim(`  … ${inCol.length - 25} more`));
  }
  return 0;
}

function printEvent(ev: RunEventRecord): void {
  const d = ev.data;
  if (ev.event === "log") {
    const role = String(d.role ?? "");
    const text = String(d.text ?? "").replace(/\s+$/, "");
    for (const line of text.split("\n")) {
      const out = `${dim(pad(role, 8))} ${line}`;
      if (d.stream === "stderr") console.error(out);
      else console.log(out);
    }
  } else if (ev.event === "phase") {
    console.log(`${statusColor(String(d.status))(`● ${d.status}`)} ${d.message ?? ""}`);
  } else if (ev.event === "artifact") {
    console.log(dim(`  ↳ wrote ${String(d.file ?? d.name)}`));
  }
}

async function streamRun(ctx: Ctx, run: Run): Promise<Run> {
  let lastSeq = 0;
  const show = (ev: RunEventRecord) => {
    if (ev.seq <= lastSeq) return;
    lastSeq = ev.seq;
    printEvent(ev);
  };
  for (const ev of ctx.store.listRunEvents(run.id)) show(ev);
  const unsubscribe = ctx.orchestrator.subscribe(run.id, show);
  const onSigint = () => {
    console.error(yellow("\nCancelling run…"));
    ctx.orchestrator.cancelRun(run.id);
  };
  process.once("SIGINT", onSigint);
  try {
    const final = await ctx.orchestrator.waitForRun(run.id);
    for (const ev of ctx.store.listRunEvents(run.id, lastSeq)) show(ev);
    return final ?? run;
  } finally {
    unsubscribe();
    process.off("SIGINT", onSigint);
  }
}

function summarize(ctx: Ctx, run: Run): number {
  const artifacts = ctx.orchestrator.getRunArtifacts(run.id);
  console.log("");
  console.log(`${bold("Run")} ${run.id} · ${run.mode} · ${statusColor(run.status)(run.status)}${run.verdict ? ` · verdict ${run.verdict}` : ""}`);
  if (run.error) console.log(`${run.status === "blocked" ? yellow("Blocked:") : red("Error:")} ${run.error}`);
  if (run.prUrl) console.log(`${green("PR:")} ${run.prUrl}`);
  if (run.worktree) console.log(dim(`Worktree: ${run.worktree} (${run.branch})`));
  const written = (Object.keys(artifacts) as Array<keyof typeof artifacts>).filter((k) => artifacts[k]);
  if (written.length) {
    console.log(bold("Artifacts"));
    for (const name of written) console.log(`  ${join(ctx.orchestrator.runsDir, run.id, ARTIFACT_FILES[name])}`);
  }
  if (run.status === "pr_ready" || run.status === "planned") return 0;
  return run.status === "blocked" ? 2 : 1;
}

async function plan(ctx: Ctx, cardId: string | undefined, provider: string | undefined): Promise<number> {
  const card = requireCard(ctx.store, cardId);
  if (provider !== undefined && !PROVIDER_IDS.includes(provider as ProviderId)) {
    throw new UsageError(`Unknown provider "${provider}". One of: ${PROVIDER_IDS.join(", ")}`);
  }
  if (provider === "demo" && ctx.mode !== "demo") throw new UsageError("Use --demo for simulated plans.");
  const planner = provider ? { provider: provider as ProviderId, model: null } : undefined;
  const started = await ctx.orchestrator.startRun(card.id, { mode: "plan", planner });
  console.log(`${bold("Planning")} ${cardTitle(card)} ${dim(`(${started.id})`)}`);
  const run = await streamRun(ctx, started);
  const text = ctx.orchestrator.readArtifact(run.id, "plan");
  if (text) {
    const summary = text.match(/## Plain-English Summary[\s\S]*?(?=\n---|\n## Technical|$)/)?.[0];
    console.log("");
    console.log(summary ? summary.trim() : text.slice(0, 1_500));
  }
  return summarize(ctx, run);
}

async function runCmd(ctx: Ctx, cardId: string | undefined, flags: Flags): Promise<number> {
  const card = requireCard(ctx.store, cardId);
  const modeFlag = flags.mode ?? "full";
  if (!["plan", "build", "full"].includes(modeFlag)) throw new UsageError("--mode must be plan, build or full.");
  const { dryRun, publishPr } = deliveryOptions(flags);
  let run = await ctx.orchestrator.startRun(card.id, { mode: modeFlag as RunMode, dryRun, publishPr });
  console.log(`${bold(`${modeFlag} run`)} ${cardTitle(card)} ${dim(`(${run.id}${dryRun ? " · dry run" : " · will publish a draft PR"})`)}`);
  run = await streamRun(ctx, run);
  return summarize(ctx, run);
}

async function daemonCmd(ctx: Ctx, flags: Flags): Promise<number> {
  let manifests = ctx.manifests.map((m) => ctx.store.getProduct(m.product.slug)?.manifest ?? m);
  if (flags.product !== undefined) {
    manifests = [requireManifest(ctx, flags.product)];
  }
  if (ctx.mode === "demo") {
    // Demo mode never calls Trello or Asana.
    const external = manifests.filter((m) => m.board.adapter === "trello" || m.board.adapter === "asana");
    for (const m of external) console.log(dim(`Skipping ${m.product.slug}: demo mode never calls ${m.board.adapter}.`));
    manifests = manifests.filter((m) => !external.includes(m));
  }
  if (!manifests.length) throw new UsageError("No products to watch. Add a configs/*.factory.config.json first.");
  const { dryRun, publishPr } = deliveryOptions(flags);
  const deps = {
    manifests, store: ctx.store, github: ctx.github, orchestrator: ctx.orchestrator,
    pendingPlan: (card: import("@infinite-arms/shared").Card) =>
      ctx.orchestrator.pendingPlanForCard?.(card) ?? null,
    dryRun, publishPr, log: (message: string) => console.log(`${dim(new Date().toISOString())} ${message}`)
  };
  const names = manifests.map((m) => `${m.product.slug} (${m.board.adapter})`).join(", ");

  if (flags.once === true) {
    console.log(`${bold("Infinite Arms daemon")} · one tick · ${names}`);
    const summary = await runDaemonTick(deps);
    console.log(`${green("✓")} synced ${summary.synced} · planned ${summary.planned} · built ${summary.built} · skipped ${summary.skipped}`);
    for (const error of summary.errors) console.error(red(`  ${error}`));
    return summary.errors.length ? 1 : 0;
  }

  console.log(`${bold("Infinite Arms daemon")} · watching ${names}${publishPr ? " · will publish draft PRs" : " · dry runs"} · Ctrl-C to stop`);
  const controller = new AbortController();
  const stop = startDaemon({ ...deps, signal: controller.signal });
  await new Promise<void>((resolve) => {
    const onSignal = () => {
      console.error(yellow("\nStopping the daemon and cancelling active runs…"));
      controller.abort();
      stop();
      ctx.orchestrator.cancelAllActiveRuns();
      resolve();
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
  });
  await ctx.orchestrator.drainActiveRuns(10_000);
  return 0;
}

function digestCmd(ctx: Ctx, slug: string | undefined, flags: Flags): number {
  const manifest = requireManifest(ctx, slug);
  const cadence = flags.cadence ?? "daily";
  if (cadence !== "daily" && cadence !== "weekly") throw new UsageError("--cadence must be daily or weekly.");
  const preview = ctx.digest.preview(manifest, cadence);
  console.log(bold(preview.subject) + dim(`  (${preview.windowLabel} · ${preview.transportNote})`));
  console.log("");
  console.log(preview.markdown);
  if (typeof flags.out === "string") {
    const out = resolve(flags.out);
    writeFileSync(out, preview.html, "utf8");
    console.log("");
    console.log(`${green("✓")} HTML preview written to ${out}`);
  }
  return 0;
}

async function main(argv: string[]): Promise<number> {
  const parsed = parseCliArgs(argv);
  if (!parsed.command || parsed.flags.help) {
    console.log(USAGE);
    return parsed.flags.help ? 0 : 1;
  }
  const ctx = openRuntime({ demo: parsed.flags.demo });
  try {
    const [first] = parsed.positionals;
    switch (parsed.command) {
      case "doctor":
        return doctor(ctx);
      case "sync":
        return await sync(ctx, first);
      case "board":
        return board(ctx, first, parsed.flags.board);
      case "plan":
        return await plan(ctx, first, parsed.flags.provider);
      case "run":
        return await runCmd(ctx, first, parsed.flags);
      case "digest":
        return digestCmd(ctx, first, parsed.flags);
      case "daemon":
        return await daemonCmd(ctx, parsed.flags);
      default:
        throw new UsageError(`Unknown command "${parsed.command}".`);
    }
  } finally {
    ctx.store.close();
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    if (err instanceof UsageError) {
      console.error(red(err.message));
      console.error(USAGE);
      process.exitCode = 64;
    } else if (err instanceof OrchestratorError) {
      console.error(red(`${err.message} (${err.code})`));
      process.exitCode = err.status === 409 ? 75 : 1;
    } else {
      console.error(red(redactTokens(err instanceof Error ? err.message : String(err))));
      process.exitCode = 1;
    }
  }
);
