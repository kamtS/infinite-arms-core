import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { ProviderRunContext } from "../../server/src/contracts.js";
import {
  redactSecrets,
  runCli,
  sanitizeOutput,
  scrubEnv,
  stripAnsi,
  truncateOutput
} from "../../server/src/providers/cli.js";
import { redactPrivatePaths } from "../../server/src/redact.js";
import { ANTIGRAVITY_NO_TOOLS_NOTE } from "../../server/src/providers/antigravity.js";
import { claudeArgs } from "../../server/src/providers/claude.js";
import { codexArgs } from "../../server/src/providers/codex.js";
import { cursorArgs } from "../../server/src/providers/cursor.js";
import { discoverProviders } from "../../server/src/providers/discover.js";
import { ANTIGRAVITY_NO_TOOLS_NOTE } from "../../server/src/providers/antigravity.js";
import { createProviders } from "../../server/src/providers/registry.js";
import { parseTfcodeJsonl, tfcodeArgs } from "../../server/src/providers/tfcode.js";

const tmp = mkdtempSync(path.join(os.tmpdir(), "factory-providers-test-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function fakeBin(name: string, script: string): string {
  const file = path.join(tmp, name);
  writeFileSync(file, `#!/usr/bin/env node\n${script}\n`, "utf8");
  chmodSync(file, 0o755);
  return file;
}

function ctx(overrides: Partial<ProviderRunContext> = {}): ProviderRunContext {
  return {
    role: "planner",
    provider: "demo",
    model: null,
    cwd: tmp,
    prompt: "Title: Fix the receipt\nPaths: demo-apps/mvp-v2/src/receipt.ts",
    readOnly: true,
    signal: new AbortController().signal,
    onLog: () => {},
    ...overrides
  };
}

const BASE_ENV = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? tmp };

describe("discoverProviders", () => {
  it("reports every CLI missing with an empty PATH, plus a ready demo row", () => {
    const rows = discoverProviders({ PATH: "" });
    const clis = rows.filter((r) => r.kind === "cli");
    expect(clis.map((r) => r.id).sort()).toEqual(["antigravity", "claude", "codex", "cursor", "tfcode"]);
    expect(clis.every((r) => r.state === "missing")).toBe(true);
    const demo = rows.find((r) => r.id === "demo")!;
    expect(demo).toMatchObject({ state: "ready", kind: "demo", authMode: "demo", detail: "Simulated runner · no repo edits" });
    expect(rows.filter((r) => r.kind === "api").every((r) => r.state === "missing")).toBe(true);
  });

  it("detects API key slots by presence and never leaks values", () => {
    const secrets = {
      ANTHROPIC_API_KEY: "sk-ant-SUPERSECRETVALUE123",
      OPENAI_API_KEY: "sk-proj-ANOTHERSECRET456",
      TOOTHFAIRY_API_KEY: "tf-THIRDSECRET789xyz",
      OPENROUTER_API_KEY: "sk-or-FOURTHSECRET000"
    };
    const rows = discoverProviders({ PATH: "", ...secrets });
    for (const id of ["anthropic", "openai", "toothfairy", "openrouter"]) {
      const row = rows.find((r) => r.id === id)!;
      expect(row.state).toBe("ready");
      expect(row.authMode).toBe("api_key");
      expect(row.supportsWrite).toBe(false);
    }
    const dump = JSON.stringify(rows);
    for (const value of Object.values(secrets)) expect(dump).not.toContain(value);
  });

  it("honours binary overrides, probes --version, and flags tfcode as policy-only read-only", () => {
    const claude = fakeBin("claude-ok", "console.log('9.9.9 (Claude Code)')");
    const tfcode = fakeBin("tfcode-broken-version", "process.exit(3)");
    const rows = discoverProviders({ PATH: process.env.PATH ?? "", FACTORY_CLAUDE_BIN: claude, FACTORY_TFCODE_BIN: tfcode, FACTORY_CODEX_BIN: path.join(tmp, "nope") });
    const c = rows.find((r) => r.id === "claude")!;
    expect(c.state).toBe("ready");
    expect(c.detail).toContain("9.9.9");
    expect(c.readOnlyEnforced).toBe(true);
    const t = rows.find((r) => r.id === "tfcode")!;
    expect(t.state).toBe("ready"); // binary exists even though --version failed
    expect(t.readOnlyEnforced).toBe(false);
    expect(rows.find((r) => r.id === "codex")!.state).toBe("missing");
  });
});

describe("output hygiene", () => {
  it("redacts sk-, ghp_, github_pat_, rk_ and re_ tokens", () => {
    const input = [
      "anthropic sk-ant-api03-abcdefghijklmnop",
      "github ghp_ABCDEFGHIJKLMNOP1234",
      "pat github_pat_11ABCDEFG_0123456789abcdef",
      "stripe rk_live_abcdefghijkl",
      "resend re_123456789abcdef"
    ].join("\n");
    const out = redactSecrets(input);
    expect(out).not.toMatch(/sk-ant|ghp_A|github_pat_1|rk_live|re_1234/);
    expect(out.match(/\[redacted\]/g)).toHaveLength(5);
    expect(redactSecrets("short sk-abc stays")).toBe("short sk-abc stays");
  });

  it("redacts worker and enrolment tokens from env and private worker paths", () => {
    const env = {
      INFINITE_ARMS_WORKER_TOKEN: "worker-bearer-secret-987654",
      INFINITE_ARMS_ENROLMENT_TOKEN: "enrol-once-secret-123456"
    };
    const out = redactSecrets("auth worker-bearer-secret-987654 enrol enrol-once-secret-123456", env);
    expect(out).toBe("auth [redacted] enrol [redacted]");

    const cleaned = redactPrivatePaths(
      [
        "user (/Users/example-worker/.codex/config.toml): warn",
        "Worktree ready at /Users/example-worker/src/acme/.worktrees/factory-123/src/app.ts:10",
        "checkout /Users/example-worker/src/acme ok",
        "markdown `/Users/example-worker/src/acme` and /Users/example-worker/src/acme.",
        "sibling /Users/example-worker-two/keep stays"
      ].join("\n"),
      {
        home: "/Users/example-worker",
        checkout: "/Users/example-worker/src/acme",
        worktree: "/Users/example-worker/src/acme/.worktrees/factory-123"
      }
    );
    expect(cleaned).toBe([
      "user (~/.codex/config.toml): warn",
      "Worktree ready at <worktree>/src/app.ts:10",
      "checkout <checkout> ok",
      "markdown `<checkout>` and <checkout>.",
      "sibling /Users/example-worker-two/keep stays"
    ].join("\n"));
  });

  it("strips ANSI codes and truncates at 200,000 chars", () => {
    expect(stripAnsi("\u001b[31mred\u001b[0m")).toBe("red");
    expect(sanitizeOutput("\u001b[1mtoken ghp_ABCDEFGHIJKL\u001b[0m")).toBe("token [redacted]");
    const long = "a".repeat(250_000) + "THE-END";
    const cut = truncateOutput(long);
    expect(cut.length).toBeLessThanOrEqual(200_000);
    expect(cut).toContain("THE-END");
    expect(cut).toContain("truncated");
  });

  it("scrubs the child env down to the base keys plus what the CLI needs", () => {
    const env = scrubEnv(
      { PATH: "/bin", HOME: "/h", GITHUB_TOKEN: "ghp_x", OPENAI_API_KEY: "sk-x", CODEX_HOME: "/c", AWS_SECRET_ACCESS_KEY: "y" },
      ["CODEX_HOME"]
    );
    expect(env.PATH).toBe("/bin");
    expect(env.CODEX_HOME).toBe("/c");
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
  });
});

describe("runCli", () => {
  it("runs without a shell, feeds stdin, and redacts both logs and output", async () => {
    const logs: string[] = [];
    const res = await runCli({
      bin: process.execPath,
      args: ["-e", "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{console.log('got:'+s+' ghp_ABCDEFGHIJKLMNOP');console.error('\\u001b[31mwarn\\u001b[0m')})", "; echo pwned"],
      cwd: tmp,
      env: BASE_ENV,
      stdin: "hello $(whoami)",
      onLog: (_s, t) => logs.push(t)
    });
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("got:hello $(whoami) [redacted]");
    expect(res.stdout).not.toContain("pwned");
    expect(res.stderr.trim()).toBe("warn");
    expect(logs.join("")).not.toContain("ghp_");
  });

  it("keeps partial and oversized log lines from exposing runner credentials", async () => {
    const logs: string[] = [];
    const res = await runCli({
      bin: process.execPath, cwd: tmp, env: { ...BASE_ENV, CURSOR_API_KEY: "fixture-credential" },
      args: ["-e", "process.stdout.write('x'.repeat(8193)+'fixture-');setTimeout(()=>console.log('credential\\n'+process.env.CURSOR_API_KEY),20)"],
      onLog: (_stream, text) => logs.push(text)
    });
    expect(res.stdout).not.toContain("fixture-credential");
    expect(logs.join("")).toBe("[long log line omitted]\n[redacted]\n");
  });

  it("kills the whole process group on timeout", async () => {
    const marker = path.join(tmp, "grandchild-survived");
    const started = Date.now();
    const res = await runCli({
      bin: process.execPath,
      args: [
        "-e",
        "const {spawn}=require('child_process');spawn(process.execPath,['-e','setTimeout(()=>require(\"fs\").writeFileSync(process.argv[1],\"x\"),1500)',process.argv[1]],{stdio:'ignore'});setInterval(()=>{},1000)",
        marker
      ],
      cwd: tmp,
      env: BASE_ENV,
      timeoutMs: 300
    });
    expect(res.stderr).toBe("");
    expect(res.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(5_000);
    await new Promise((r) => setTimeout(r, 1_800));
    expect(() => readFileSync(marker)).toThrow();
  });

  it("cancels on AbortSignal and reports a missing binary as exit 127", async () => {
    const controller = new AbortController();
    const p = runCli({ bin: process.execPath, args: ["-e", "setInterval(()=>{},1000)"], cwd: tmp, env: BASE_ENV, signal: controller.signal });
    setTimeout(() => controller.abort(), 100);
    const res = await p;
    expect(res.aborted).toBe(true);
    const missing = await runCli({ bin: path.join(tmp, "does-not-exist"), args: [], cwd: tmp, env: BASE_ENV });
    expect(missing.exitCode).toBe(127);
  });
});

describe("adapter command lines", () => {
  it("claude", () => {
    expect(claudeArgs(true, null)).toEqual(["-p", "--no-session-persistence", "--output-format", "text", "--permission-mode", "plan"]);
    expect(claudeArgs(false, "opus")).toEqual([
      "-p", "--no-session-persistence", "--output-format", "text", "--permission-mode", "acceptEdits", "--permission-prompts", "none", "--model", "opus"
    ]);
  });
  it("codex", () => {
    expect(codexArgs(true, null, "/t/out")).toEqual(["exec", "--sandbox", "read-only", "--ephemeral", "--output-last-message", "/t/out", "-"]);
    expect(codexArgs(false, "gpt-5", "/t/out")).toEqual([
      "exec", "--approve-for-me", "--ephemeral", "-m", "gpt-5", "--output-last-message", "/t/out", "-"
    ]);
  });
  it("tfcode", () => {
    expect(tfcodeArgs(true, null)).toEqual(["run", "--agent", "plan", "--format", "json"]);
    expect(tfcodeArgs(false, "tf/glm")).toEqual(["run", "--agent", "build", "--auto", "--format", "json", "--model=tf/glm"]);
  });
  it("cursor", () => {
    expect(cursorArgs(true, null)).toEqual(["agent", "-p", "--output-format", "text", "--mode", "plan"]);
    expect(cursorArgs(false, "grok")).toEqual(["agent", "-p", "--output-format", "text", "--force", "--model", "grok"]);
  });
});

describe("tfcode JSONL parsing", () => {
  it("collects assistant text and fails closed on error events", () => {
    const ok = parseTfcodeJsonl(
      [
        '{"type":"step_start","part":{"type":"step-start"}}',
        '{"type":"text","part":{"type":"text","text":"Looks good."}}',
        "not json",
        '{"type":"text","part":{"type":"text","text":"VERDICT: PASS"}}'
      ].join("\n")
    );
    expect(ok.text).toBe("Looks good.\nVERDICT: PASS");
    expect(ok.error).toBeNull();
    const bad = parseTfcodeJsonl('{"type":"text","part":{"type":"text","text":"hi"}}\n{"type":"error","error":{"message":"quota exceeded"}}');
    expect(bad.error).toBe("quota exceeded");
  });
});

describe("registry + adapters with fake binaries", () => {
  it("claude passes the prompt on stdin, scrubs env, and refuses flag-like models", async () => {
    const bin = fakeBin(
      "claude-echo",
      "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{console.log(JSON.stringify({args:process.argv.slice(2),stdin:s,gh:process.env.GITHUB_TOKEN??null,oa:process.env.OPENAI_API_KEY??null}))})"
    );
    const reg = createProviders({ ...BASE_ENV, FACTORY_CLAUDE_BIN: bin, GITHUB_TOKEN: "ghp_LEAKLEAKLEAK1", OPENAI_API_KEY: "sk-LEAKLEAKLEAK" });
    const res = await reg.run(ctx({ provider: "claude", prompt: "PLAN THIS" }));
    expect(res.ok).toBe(true);
    const seen = JSON.parse(res.output);
    expect(seen.args).toEqual(claudeArgs(true, null));
    expect(seen.stdin).toBe("PLAN THIS");
    expect(seen.gh).toBeNull();
    expect(seen.oa).toBeNull();

    const flag = await reg.run(ctx({ provider: "claude", model: "--dangerously-skip-permissions" }));
    expect(flag.ok).toBe(false);
    expect(flag.blockedReason).toMatch(/flag/);
  });

  it("codex reads the final message from --output-last-message and cleans it up", async () => {
    const bin = fakeBin(
      "codex-fake",
      "const a=process.argv.slice(2);const f=a[a.indexOf('--output-last-message')+1];process.stdin.resume();process.stdin.on('end',()=>{console.log('noisy progress');require('fs').writeFileSync(f,'FINAL ANSWER\\nVERDICT: PASS');console.error(f)})"
    );
    const reg = createProviders({ ...BASE_ENV, FACTORY_CODEX_BIN: bin });
    const res = await reg.run(ctx({ provider: "codex", role: "reviewer" }));
    expect(res.ok).toBe(true);
    expect(res.output).toBe("FINAL ANSWER\nVERDICT: PASS");
  });

  it("missing CLIs, antigravity and API slots return clean blocked reasons", async () => {
    const reg = createProviders({ PATH: "" });
    expect((await reg.run(ctx({ provider: "codex" }))).blockedReason).toMatch(/not installed/);
    expect((await reg.run(ctx({ provider: "antigravity" }))).blockedReason).toMatch(/not installed/);
    expect((await reg.run(ctx({ provider: "anthropic" }))).blockedReason).toBe("Anthropic API key is not set in the environment.");

    const keyed = createProviders({ PATH: "", OPENAI_API_KEY: "sk-whatever-123456789" });
    expect((await keyed.run(ctx({ provider: "openai", readOnly: false, role: "builder" }))).blockedReason).toBe(
      "API key is configured, but direct repo editing requires a local CLI runner or sandbox adapter."
    );
    expect((await keyed.run(ctx({ provider: "openai" }))).blockedReason).toMatch(/local CLI runners or Demo mode/);
  });

  it("demo produces a plain-English Plan Card and a PASS review", async () => {
    const reg = createProviders({ NODE_ENV: "test", PATH: "" });
    const logs: string[] = [];
    const plan = await reg.run(ctx({ cardTitle: "Fix the receipt", onLog: (_s, t) => logs.push(t) }));
    expect(plan.ok).toBe(true);
    expect(plan.simulated).toBe(true);
    for (const needle of ["## Plain-English Summary", "Size: S", "Affected Area", "What I Need From You", "## Technical Plan"]) {
      expect(plan.output).toContain(needle);
    }
    expect(logs.length).toBeGreaterThan(0);
    const review = await reg.run(ctx({ role: "reviewer" }));
    expect(review.output.trim().split("\n").pop()).toBe("VERDICT: PASS");
  });
});

describe("Antigravity", () => {
  it("sends one stdin turn in sandboxed plan mode and uses only the final response", async () => {
    const bin = fakeBin("agy", `
      const args = process.argv.slice(2);
      const input = JSON.parse(require("fs").readFileSync(0, "utf8"));
      console.log(JSON.stringify({event:"step_update", text:"VERDICT: PASS"}));
      console.log(JSON.stringify({event:"result",result:{status:"SUCCESS",response: JSON.stringify({args,input})}}));
    `);
    const reg = createProviders({ ...BASE_ENV, FACTORY_ANTIGRAVITY_BIN: bin });
    const request = ctx({ provider: "antigravity", role: "reviewer", model: "gemini-4-neon" });
    const result = await reg.run(request);
    expect(result.ok).toBe(true);
    expect(JSON.parse(result.output)).toEqual({
      args: ["--print=", "--input-format", "stream-json", "--output-format", "stream-json",
        "--mode", "plan", "--sandbox", "--model", request.model],
      input: { event: "user", message: { content: `${request.prompt}\n\n${ANTIGRAVITY_NO_TOOLS_NOTE}` } }
    });
    expect((await reg.run({ ...request, role: "builder", readOnly: false })).blockedReason).toMatch(/cannot run write phases/);
    expect((await reg.run({ ...request, model: "--flag" })).blockedReason).toMatch(/flag/);
  });

  it("rejects unsuccessful responses even on exit zero", async () => {
    const bin = fakeBin("agy-error", 'console.log(JSON.stringify({event:"result",result:{status:"ERROR",response:"VERDICT: PASS"}}))');
    const reg = createProviders({ ...BASE_ENV, FACTORY_ANTIGRAVITY_BIN: bin });
    const result = await reg.run(ctx({ provider: "antigravity" }));
    expect(result.ok).toBe(false);
    expect(result.output).not.toContain("PASS");
    expect(result.output).toContain("result status ERROR");
  });

  it("names an empty successful response", async () => {
    const bin = fakeBin("agy-empty", 'console.log(JSON.stringify({event:"result",result:{status:"SUCCESS",response:""}}))');
    const reg = createProviders({ ...BASE_ENV, FACTORY_ANTIGRAVITY_BIN: bin });
    const result = await reg.run(ctx({ provider: "antigravity" }));
    expect(result.ok).toBe(false);
    expect(result.output).toContain("result status SUCCESS with an empty response");
  });

  it("says why a run ended without a terminal result", async () => {
    const bin = fakeBin("agy-trunc", 'console.log(JSON.stringify({event:"step_update",text:"VERDICT: PASS"}))');
    const reg = createProviders({ ...BASE_ENV, FACTORY_ANTIGRAVITY_BIN: bin });
    const result = await reg.run(ctx({ provider: "antigravity" }));
    expect(result.ok).toBe(false);
    expect(result.output).toContain('last event was "step_update" after 1 line(s)');
  });
});
