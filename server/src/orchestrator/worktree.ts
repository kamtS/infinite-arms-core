import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, realpathSync, symlinkSync } from "node:fs";
import path from "node:path";
import { sanitizeOutput, scrubEnv } from "../providers/cli.js";

export interface GitResult {
  stdout: string;
  stderr: string;
  code: number;
}

export class WorktreeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorktreeError";
  }
}

const GIT_ENV_KEYS = ["SSH_AUTH_SOCK", "GIT_SSH_COMMAND", "XDG_CONFIG_HOME"] as const;

/** Run git with an argv vector (no shell). Never throws; check `code`. */
export function git(cwd: string, args: string[], opts: { timeoutMs?: number; maxBuffer?: number } = {}): Promise<GitResult> {
  return new Promise((resolve) => {
    execFile(
      "git",
      args,
      {
        cwd,
        env: { ...scrubEnv(process.env, GIT_ENV_KEYS), GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
        shell: false,
        timeout: opts.timeoutMs ?? 60_000,
        maxBuffer: opts.maxBuffer ?? 32 * 1024 * 1024,
        encoding: "utf8"
      },
      (err, stdout, stderr) => {
        const rawCode = err ? (err as { code?: unknown }).code : 0;
        const code = typeof rawCode === "number" ? rawCode : err ? 1 : 0;
        resolve({ stdout: String(stdout ?? ""), stderr: sanitizeOutput(String(stderr ?? "")), code });
      }
    );
  });
}

async function gitOk(cwd: string, args: string[], what: string, timeoutMs?: number): Promise<string> {
  const res = await git(cwd, args, timeoutMs ? { timeoutMs } : {});
  if (res.code !== 0) {
    throw new WorktreeError(`${what} failed: ${res.stderr.trim() || `git ${args[0]} exited ${res.code}`}`);
  }
  return res.stdout;
}

/** The checkout must exist, be a git repo, and not be mid-merge/rebase/cherry-pick. */
export async function assertRepoReady(checkout: string): Promise<void> {
  if (!existsSync(checkout)) {
    throw new WorktreeError(`Checkout not found at ${checkout}. Clone the repo there or fix product.checkout.`);
  }
  const inside = await git(checkout, ["rev-parse", "--is-inside-work-tree"]);
  if (inside.code !== 0 || inside.stdout.trim() !== "true") {
    throw new WorktreeError(`${checkout} is not a git working tree.`);
  }
  const markers: Array<[string, string]> = [
    ["MERGE_HEAD", "a merge"],
    ["rebase-merge", "a rebase"],
    ["rebase-apply", "a rebase or am"],
    ["CHERRY_PICK_HEAD", "a cherry-pick"],
    ["REVERT_HEAD", "a revert"]
  ];
  for (const [marker, label] of markers) {
    const res = await git(checkout, ["rev-parse", "--git-path", marker]);
    if (res.code !== 0) continue;
    const p = path.resolve(checkout, res.stdout.trim());
    if (existsSync(p)) {
      throw new WorktreeError(`The checkout is in the middle of ${label}. Finish or abort it before starting a factory run.`);
    }
  }
}

/** Base commit: origin/<default> when it exists (after a best-effort fetch), else the local branch. */
export async function resolveBaseSha(checkout: string, defaultBranch: string, fetch = true): Promise<{ sha: string; ref: string }> {
  if (fetch) {
    await git(checkout, ["fetch", "--quiet", "origin", defaultBranch], { timeoutMs: 30_000 });
  }
  for (const ref of [`refs/remotes/origin/${defaultBranch}`, `refs/heads/${defaultBranch}`]) {
    const res = await git(checkout, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    if (res.code === 0 && res.stdout.trim()) {
      return { sha: res.stdout.trim(), ref: ref.replace(/^refs\/(remotes|heads)\//, "") };
    }
  }
  throw new WorktreeError(`Could not resolve default branch "${defaultBranch}" in ${checkout}.`);
}

export function worktreePathFor(checkout: string, shortId: string): string {
  return path.join(checkout, ".worktrees", `factory-${shortId}`);
}

export async function createWorktree(checkout: string, worktreePath: string, branch: string, baseSha: string): Promise<void> {
  if (existsSync(worktreePath)) {
    throw new WorktreeError(`Worktree path already exists: ${worktreePath}`);
  }
  mkdirSync(path.dirname(worktreePath), { recursive: true });
  await gitOk(checkout, ["worktree", "add", "-b", branch, worktreePath, baseSha], "Creating the worktree");
}

export async function removeWorktree(checkout: string, worktreePath: string, branch?: string): Promise<void> {
  await git(checkout, ["worktree", "remove", "--force", worktreePath]);
  if (branch) {
    await git(checkout, ["branch", "-D", branch]);
  }
}

/**
 * Share the main checkout's installed dependencies with the worktree so
 * verification can run without a fresh install. Returns the repo-relative
 * symlink paths, which callers must exclude from diffs and commits.
 */
export function linkDependencies(checkout: string, worktreePath: string, relDirs: string[]): string[] {
  const linked: string[] = [];
  for (const rel of new Set(["." , ...relDirs])) {
    const src = path.resolve(checkout, rel, "node_modules");
    const dest = path.resolve(worktreePath, rel, "node_modules");
    if (!dest.startsWith(path.resolve(worktreePath) + path.sep)) continue;
    if (!existsSync(src) || existsSync(dest)) continue;
    try {
      if (!lstatSync(src).isDirectory()) continue;
      // Never create missing directories through a repository symlink.
      if (!insideWorktree(worktreePath, path.dirname(dest))) continue;
      symlinkSync(src, dest, "dir");
      linked.push(path.relative(worktreePath, dest).split(path.sep).join("/"));
    } catch {
      /* best effort */
    }
  }
  return linked;
}

/** Resolve existing directories on disk, including any symlinked parents. */
export function insideWorktree(root: string, directory: string): boolean {
  try {
    const rel = path.relative(realpathSync(root), realpathSync(directory));
    return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
  } catch {
    return false;
  }
}

/** Paths from `git status --porcelain=v1 -z`, including both sides of renames. */
export function parsePorcelainZ(raw: string): string[] {
  const out: string[] = [];
  const parts = raw.split("\0");
  for (let i = 0; i < parts.length; i += 1) {
    const entry = parts[i]!;
    if (entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    out.push(entry.slice(3));
    if (xy[0] === "R" || xy[0] === "C") {
      const from = parts[i + 1];
      if (from) out.push(from);
      i += 1;
    }
  }
  return out;
}

/**
 * Fingerprint of the working tree: HEAD, status, and a hash of the working
 * diff. Taken before and after read-only phases to catch unauthorised edits.
 */
export async function snapshotWorktree(dir: string, ignore: string[] = []): Promise<string> {
  const head = await headSha(dir);
  const branch = await currentBranch(dir);
  const status = await gitOk(dir, ["status", "--porcelain=v1", "--untracked-files=all", "-z"], "Reading git status");
  const paths = parsePorcelainZ(status).filter((p) => !isIgnored(p, ignore));
  const diff = await gitOk(dir, ["diff", "HEAD", "--binary"], "Reading worktree contents");
  const diffHash = createHash("sha256").update(diff).digest("hex");
  return JSON.stringify({ head, branch, status: status.split("\0").filter((e) => e && !isIgnored(e.slice(3), ignore)), paths, diffHash });
}

export function describeSnapshotChange(before: string, after: string): string {
  try {
    const a = JSON.parse(before) as { head: string; paths: string[] };
    const b = JSON.parse(after) as { head: string; paths: string[] };
    if (a.head !== b.head) return "HEAD moved (a commit or checkout happened)";
    const added = b.paths.filter((p) => !a.paths.includes(p));
    if (added.length) return `files changed: ${added.slice(0, 10).join(", ")}`;
    return "tracked file contents changed";
  } catch {
    return "working tree changed";
  }
}

function isIgnored(p: string, ignore: string[]): boolean {
  return ignore.some((i) => p === i || p.startsWith(`${i}/`));
}

export async function committedFiles(dir: string, baseSha: string): Promise<string[]> {
  const names = await gitOk(dir, ["diff", "--name-only", "--no-renames", "-z", `${baseSha}...HEAD`], "Listing committed changes");
  return names.split("\0").filter(Boolean).sort();
}

/** Every path changed since the base: committed, staged, unstaged and untracked. */
export async function changedFiles(dir: string, baseSha: string, ignore: string[] = []): Promise<string[]> {
  const set = new Set(await committedFiles(dir, baseSha));
  const status = await gitOk(dir, ["status", "--porcelain=v1", "--untracked-files=all", "-z"], "Reading git status");
  for (const p of parsePorcelainZ(status)) set.add(p);
  return [...set].filter((p) => !isIgnored(p, ignore)).sort();
}

export async function diffStat(dir: string, baseSha: string): Promise<string> {
  return gitOk(dir, ["diff", "--stat", `${baseSha}...HEAD`], "Computing diff stat");
}

export async function fullDiff(dir: string, baseSha: string): Promise<string> {
  return gitOk(dir, ["diff", `${baseSha}...HEAD`], "Reading the change for review");
}

export async function currentBranch(dir: string): Promise<string> {
  return (await gitOk(dir, ["rev-parse", "--abbrev-ref", "HEAD"], "Reading the branch")).trim();
}

export async function headSha(dir: string): Promise<string> {
  return (await gitOk(dir, ["rev-parse", "HEAD"], "Reading HEAD")).trim();
}

/** A passing check must describe the same commit the reviewer and publisher see. */
export async function matchesCommit(dir: string, branch: string, sha: string): Promise<boolean> {
  if (await currentBranch(dir) !== branch || await headSha(dir) !== sha) return false;
  const status = await gitOk(dir, ["status", "--porcelain=v1", "--untracked-files=no"], "Checking tracked changes");
  return !status;
}

/** Stage everything except the excluded paths and commit. Returns false when there was nothing to commit. */
export async function commitAll(dir: string, message: string, exclude: string[] = []): Promise<boolean> {
  const pathspec = [".", ...exclude.map((e) => `:(exclude)${e}`)];
  await gitOk(dir, ["add", "-A", "--", ...pathspec], "Staging changes");
  const staged = await git(dir, ["diff", "--cached", "--quiet"]);
  if (staged.code === 0) return false;
  if (staged.code !== 1) throw new WorktreeError("Could not inspect staged changes.");
  const commit = await git(dir, ["commit", "-m", message], { timeoutMs: 5 * 60_000 });
  if (commit.code !== 0) {
    // Retry with a neutral identity only when the repo has none configured.
    if (/user\.(name|email)|identity/i.test(commit.stderr)) {
      await gitOk(
        dir,
        ["-c", "user.name=Infinite Arms", "-c", "user.email=infinite-arms@localhost", "commit", "-m", message],
        "Committing changes",
        5 * 60_000
      );
      return true;
    }
    throw new WorktreeError(`Committing changes failed: ${commit.stderr.trim() || `exit ${commit.code}`}`);
  }
  return true;
}
