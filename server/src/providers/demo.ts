import type { ProviderExecutionResult, ProviderRunContext } from "../contracts.js";

function demoDelayMs(env: NodeJS.ProcessEnv): number {
  if (env.NODE_ENV === "test" || env.FACTORY_FAST_DEMO === "1" || env.VITEST) return 10;
  return 200;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error("aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(new Error("aborted"));
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Pull the user-facing title out of the prompt when the caller did not pass one. */
function titleFrom(ctx: ProviderRunContext): string {
  if (ctx.cardTitle) return ctx.cardTitle;
  const match = /^Title:\s*(.+)$/m.exec(ctx.prompt);
  return match?.[1]?.trim() || "the requested change";
}

function areaFrom(prompt: string): string {
  const match = /^Paths:\s*(.+)$/m.exec(prompt);
  const paths = match?.[1]?.trim();
  if (!paths || paths === "(none given)") return "The part of the product this card describes";
  const first = paths.split(",")[0]!.trim();
  const top = first.split("/").filter(Boolean).slice(0, 2).join("/");
  return `The ${top || first} area of the product`;
}

export function demoPlanCard(title: string, prompt: string): string {
  return [
    `# Plan Card: ${title}`,
    "",
    "## Plain-English Summary",
    "",
    `We will make a small, contained change so that "${title}" works the way the card asks. Nothing else in the product changes, and the change can be undone by closing the pull request.`,
    "",
    "Size: S",
    "",
    `Affected Area: ${areaFrom(prompt)}`,
    "",
    "What I Need From You: Approve this plan so the builder can start. No access, data or deploys are needed.",
    "",
    "---",
    "",
    "## Technical Plan",
    "",
    "1. Locate the code path described in the card and confirm the current behaviour with a failing test.",
    "2. Make the smallest change that fixes it, following the repo's AGENTS.md conventions.",
    "3. Add or update unit tests next to the changed module.",
    "4. Run the board's verification profile and keep the diff under ~150 lines.",
    "",
    "## Risks",
    "",
    "- Low. No protected paths, schema changes or deploy configuration are involved.",
    "",
    "_Simulated by the Demo runner. No repository files were read or changed._"
  ].join("\n");
}

export function demoDiffSummary(title: string): string {
  return [
    `# Simulated change for: ${title}`,
    "",
    " src/feature/handler.ts      | 18 ++++++++++++------",
    " src/feature/handler.test.ts | 24 ++++++++++++++++++++++++",
    " 2 files changed, 36 insertions(+), 6 deletions(-)",
    "",
    "_Demo runner: this diff is illustrative. No repository files were changed._"
  ].join("\n");
}

export function demoReview(title: string): string {
  return [
    `# Independent review: ${title}`,
    "",
    "- Scope matches the approved plan; no unrelated files touched.",
    "- Tests cover the reported behaviour and the happy path.",
    "- No protected paths, secrets or deploy configuration in the diff.",
    "",
    "_Simulated by the Demo runner._",
    "",
    "VERDICT: PASS"
  ].join("\n");
}

const LOG_SCRIPTS: Record<ProviderRunContext["role"], string[]> = {
  planner: [
    "Reading card and product notes…",
    "Checking protected paths and verification profiles…",
    "Drafting plain-English Plan Card…",
    "Plan Card ready."
  ],
  builder: [
    "Checking out isolated worktree (simulated)…",
    "Applying approved plan…",
    "Writing tests…",
    "Build step finished (no repo edits in Demo mode)."
  ],
  reviewer: [
    "Reading card spec and diff…",
    "Checking verification output…",
    "Writing independent verdict…"
  ]
};

/** A realistic but fully simulated runner. Never touches the filesystem or network. */
export async function runDemo(ctx: ProviderRunContext, env: NodeJS.ProcessEnv): Promise<ProviderExecutionResult> {
  const delay = demoDelayMs(env);
  const title = titleFrom(ctx);
  try {
    for (const line of LOG_SCRIPTS[ctx.role]) {
      await sleep(delay, ctx.signal);
      ctx.onLog("stdout", `[demo:${ctx.role}] ${line}\n`);
    }
  } catch {
    return {
      ok: false,
      output: "Cancelled.",
      exitCode: 130,
      provider: "demo",
      model: ctx.model,
      authMode: "demo",
      simulated: true
    };
  }
  const output =
    ctx.role === "planner"
      ? demoPlanCard(title, ctx.prompt)
      : ctx.role === "builder"
        ? demoDiffSummary(title)
        : demoReview(title);
  return {
    ok: true,
    output,
    exitCode: 0,
    provider: "demo",
    model: ctx.model,
    authMode: "demo",
    simulated: true
  };
}
