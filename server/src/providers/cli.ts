import { spawn } from "node:child_process";
import { sanitizeOutput } from "../redact.js";
export { redactSecrets, stripAnsi, sanitizeOutput } from "../redact.js";

/** Hard cap on any output we keep in memory, return, or persist. */
export const MAX_OUTPUT_CHARS = 200_000;

/** Grace period between SIGTERM and SIGKILL when cancelling a process group. */
export const KILL_GRACE_MS = 1_000;

/**
 * Keep the head and tail of long output (errors usually sit at the end) and
 * never split a UTF-16 surrogate pair.
 */
export function truncateOutput(text: string, max = MAX_OUTPUT_CHARS): string {
  if (text.length <= max) {
    return text;
  }
  const marker = `\n…[truncated ${text.length - max} chars]…\n`;
  const budget = Math.max(0, max - marker.length);
  let headEnd = Math.floor(budget / 2);
  let tailStart = text.length - (budget - headEnd);
  if (headEnd > 0 && isHighSurrogate(text.charCodeAt(headEnd - 1))) {
    headEnd -= 1;
  }
  if (tailStart < text.length && isLowSurrogate(text.charCodeAt(tailStart))) {
    tailStart += 1;
  }
  return text.slice(0, headEnd) + marker + text.slice(tailStart);
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}
function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** Variables every child gets. None of them carry credentials. */
export const BASE_ENV_KEYS = ["PATH", "HOME", "USER", "LANG", "TERM", "TMPDIR", "SHELL", "LC_ALL"] as const;

/**
 * Build a child environment from scratch: the base keys plus only the extra
 * keys a specific CLI needs. Never forwards unrelated API keys or GitHub tokens.
 */
export function scrubEnv(
  source: NodeJS.ProcessEnv,
  extraKeys: readonly string[] = [],
  overrides: Record<string, string> = {}
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const key of [...BASE_ENV_KEYS, ...extraKeys]) {
    const value = source[key];
    if (typeof value === "string" && value.length > 0) {
      out[key] = value;
    }
  }
  out.NO_COLOR = "1";
  out.FORCE_COLOR = "0";
  return { ...out, ...overrides };
}

export interface RunCliOptions {
  bin: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdin?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  onLog?: (stream: "stdout" | "stderr", text: string) => void;
}

export interface RunCliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  spawnError?: string;
}

/** Bounded accumulator: keeps the first and last MAX chars without unbounded growth. */
class BoundedBuffer {
  private head = "";
  private tail = "";
  private dropped = 0;

  constructor(private readonly max: number) {}

  push(chunk: string): void {
    if (this.head.length < this.max) {
      const room = this.max - this.head.length;
      this.head += chunk.slice(0, room);
      chunk = chunk.slice(room);
      if (!chunk) return;
    }
    this.tail += chunk;
    if (this.tail.length > this.max) {
      this.dropped += this.tail.length - this.max;
      this.tail = this.tail.slice(this.tail.length - this.max);
    }
  }

  value(env: NodeJS.ProcessEnv): string {
    const joined = this.dropped > 0 ? `${this.head}\n…[${this.dropped} chars dropped]…\n${this.tail}` : this.head + this.tail;
    return truncateOutput(sanitizeOutput(joined, env));
  }
}

/** Splits streamed chunks into whole lines so a secret is never split across two redaction passes. */
class LineEmitter {
  private pending = "";
  private skipping = false;

  constructor(
    private readonly stream: "stdout" | "stderr",
    private readonly env: NodeJS.ProcessEnv,
    private readonly onLog?: RunCliOptions["onLog"]
  ) {}

  push(chunk: string): void {
    if (!this.onLog) return;
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf("\n", start);
      const end = newline < 0 ? chunk.length : newline + 1;
      if (!this.skipping) {
        this.pending += chunk.slice(start, end);
        // Do not flush a partial line: a token could straddle the boundary.
        if (this.pending.length > 8192) {
          this.pending = "";
          this.skipping = true;
          this.onLog(this.stream, "[long log line omitted]\n");
        }
      }
      if (newline >= 0) this.flush();
      start = end;
    }
  }

  flush(): void {
    if (this.pending) {
      const clean = sanitizeOutput(this.pending, this.env);
      if (clean.trim()) this.onLog?.(this.stream, clean);
    }
    this.pending = "";
    this.skipping = false;
  }
}

/** Signal a whole process group (negative pid). Falls back to the single pid. */
function killGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      /* already gone */
    }
  }
}

/**
 * Run a binary with an argument vector (never a shell string). The child is a
 * process-group leader so cancellation reaches every grandchild it spawns.
 */
export function runCli(opts: RunCliOptions): Promise<RunCliResult> {
  return new Promise((resolve) => {
    const stdoutBuf = new BoundedBuffer(MAX_OUTPUT_CHARS);
    const stderrBuf = new BoundedBuffer(MAX_OUTPUT_CHARS);
    const stdoutLines = new LineEmitter("stdout", opts.env, opts.onLog);
    const stderrLines = new LineEmitter("stderr", opts.env, opts.onLog);
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;

    const finish = (exitCode: number, spawnError?: string) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      stdoutLines.flush();
      stderrLines.flush();
      resolve({
        exitCode,
        stdout: stdoutBuf.value(opts.env),
        stderr: stderrBuf.value(opts.env),
        timedOut,
        aborted,
        ...(spawnError ? { spawnError: sanitizeOutput(spawnError, opts.env) } : {})
      });
    };

    if (opts.signal?.aborted) {
      aborted = true;
      finish(130, "Cancelled before start");
      return;
    }

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(opts.bin, opts.args, {
        cwd: opts.cwd,
        env: opts.env,
        shell: false,
        detached: true,
        stdio: ["pipe", "pipe", "pipe"]
      });
    } catch (err) {
      finish(127, err instanceof Error ? err.message : String(err));
      return;
    }

    const terminate = () => {
      if (killTimer) return;
      killGroup(child.pid, "SIGTERM");
      killTimer = setTimeout(() => killGroup(child.pid, "SIGKILL"), KILL_GRACE_MS);
      killTimer.unref();
    };

    function onAbort() {
      aborted = true;
      terminate();
    }
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    if (opts.timeoutMs && opts.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        terminate();
      }, opts.timeoutMs);
      timer.unref();
    }

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdoutBuf.push(chunk);
      stdoutLines.push(chunk);
    });
    child.stderr?.on("data", (chunk: string) => {
      stderrBuf.push(chunk);
      stderrLines.push(chunk);
    });

    child.on("error", (err) => {
      finish((err as NodeJS.ErrnoException).code === "ENOENT" ? 127 : 1, err.message);
    });
    // The SIGKILL escalation timer is deliberately left running after close:
    // grandchildren in the group may outlive the leader.
    child.on("close", (code, signal) => {
      const exitCode = code ?? (signal ? 128 + (signal === "SIGKILL" ? 9 : 15) : 1);
      finish(exitCode);
    });

    if (child.stdin) {
      child.stdin.on("error", () => {
        /* child closed stdin early; exit code tells the story */
      });
      child.stdin.end(opts.stdin ?? "");
    }
  });
}
