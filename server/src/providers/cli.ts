import { spawn } from "node:child_process";

/** Hard cap on any output we keep in memory, return, or persist. */
export const MAX_OUTPUT_CHARS = 200_000;

/** Grace period between SIGTERM and SIGKILL when cancelling a process group. */
export const KILL_GRACE_MS = 1_000;

const SECRET_PATTERN = /\b(sk-(?:live_|test_|proj-)?|sk_live_|sk_test_|ghp_|gho_|github_pat_|rk_|re_|whsec_)[A-Za-z0-9_-]{8,}/g;

// CSI, OSC and single-character escape sequences.
const ANSI_PATTERN =
  // eslint-disable-next-line no-control-regex
  /\u001B\[[0-?]*[ -/]*[@-~]|\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)|\u001B[@-Z\\-_]|\u009B[0-?]*[ -/]*[@-~]/g;

const LIVE_SECRET_ENV_KEYS = [
  "TRELLO_API_KEY",
  "TRELLO_API_TOKEN",
  "ASANA_ACCESS_TOKEN",
  "RESEND_API_KEY",
  "INFINITE_ARMS_API_TOKEN",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "TOOTHFAIRY_API_KEY",
  "OPENROUTER_API_KEY"
] as const;

/** Replace anything that looks like an API key, GitHub token, or live env credential with `[redacted]`. */
export function redactSecrets(text: string, env: NodeJS.ProcessEnv = process.env): string {
  let out = text.replace(SECRET_PATTERN, "[redacted]");
  for (const key of LIVE_SECRET_ENV_KEYS) {
    const val = env[key]?.trim();
    if (val && val.length >= 6) {
      out = out.replaceAll(val, "[redacted]");
    }
  }
  return out;
}

export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, "");
}

/** Strip terminal escapes, then redact secrets. Every log line and returned output goes through this. */
export function sanitizeOutput(text: string): string {
  return redactSecrets(stripAnsi(text));
}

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

  value(): string {
    const joined = this.dropped > 0 ? `${this.head}\n…[${this.dropped} chars dropped]…\n${this.tail}` : this.head + this.tail;
    return truncateOutput(sanitizeOutput(joined));
  }
}

/** Splits streamed chunks into whole lines so a secret is never split across two redaction passes. */
class LineEmitter {
  private pending = "";

  constructor(
    private readonly stream: "stdout" | "stderr",
    private readonly onLog?: RunCliOptions["onLog"]
  ) {}

  push(chunk: string): void {
    if (!this.onLog) return;
    this.pending += chunk;
    const lastNewline = this.pending.lastIndexOf("\n");
    if (lastNewline === -1) {
      // Avoid holding a pathological newline-free stream forever.
      if (this.pending.length > 8_192) this.flush();
      return;
    }
    const complete = this.pending.slice(0, lastNewline + 1);
    this.pending = this.pending.slice(lastNewline + 1);
    this.emit(complete);
  }

  flush(): void {
    if (this.pending) {
      this.emit(this.pending);
      this.pending = "";
    }
  }

  private emit(text: string): void {
    const clean = sanitizeOutput(text);
    if (clean.trim().length > 0) {
      this.onLog?.(this.stream, clean);
    }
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
    const stdoutLines = new LineEmitter("stdout", opts.onLog);
    const stderrLines = new LineEmitter("stderr", opts.onLog);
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
        stdout: stdoutBuf.value(),
        stderr: stderrBuf.value(),
        timedOut,
        aborted,
        ...(spawnError ? { spawnError: sanitizeOutput(spawnError) } : {})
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
