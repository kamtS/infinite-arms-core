import path from "node:path";
import type { ProtectedRule } from "@infinite-arms/shared";

export interface PathFinding {
  path: string;
  reason: string;
}

export interface PathEvaluation {
  denied: PathFinding[];
  planOnly: PathFinding[];
}

/**
 * Normalise a repo-relative path to POSIX form. Returns null for absolute
 * paths or paths that climb out of the repository.
 */
export function normalizeRepoPath(input: string): string | null {
  const slashed = input.trim().replace(/\\/g, "/");
  if (!slashed) return null;
  if (slashed.startsWith("/") || /^[A-Za-z]:\//.test(slashed)) return null;
  const normalized = path.posix.normalize(slashed).replace(/^(\.\/)+/, "").replace(/\/+$/, "");
  if (normalized === "." || normalized === "") return null;
  if (normalized === ".." || normalized.startsWith("../")) return null;
  return normalized;
}

const regexCache = new Map<string, RegExp>();

/**
 * Compile a glob to an anchored RegExp. Supports `**` (any depth, including
 * zero directories), `*` (within a segment), and `?` (one char). Matching is
 * case-insensitive so `.ENV.local` cannot slip past a `.env.*` rule on macOS.
 */
export function globToRegExp(glob: string): RegExp {
  const cached = regexCache.get(glob);
  if (cached) return cached;
  const g = glob.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  let re = "";
  let i = 0;
  while (i < g.length) {
    const ch = g[i]!;
    if (ch === "*") {
      if (g[i + 1] === "*") {
        const atSegmentStart = i === 0 || g[i - 1] === "/";
        const followedBySlash = g[i + 2] === "/";
        const atEnd = i + 2 === g.length;
        if (atSegmentStart && followedBySlash) {
          re += "(?:.*/)?";
          i += 3;
          continue;
        }
        if (atSegmentStart && atEnd) {
          // "dir/**" matches the dir itself and everything below it.
          if (re.endsWith("/")) {
            re = re.slice(0, -1) + "(?:/.*)?";
          } else {
            re += ".*";
          }
          i += 2;
          continue;
        }
        re += ".*";
        i += 2;
        continue;
      }
      re += "[^/]*";
      i += 1;
      continue;
    }
    if (ch === "?") {
      re += "[^/]";
      i += 1;
      continue;
    }
    re += /[.+^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
    i += 1;
  }
  const compiled = new RegExp(`^${re}$`, "i");
  regexCache.set(glob, compiled);
  return compiled;
}

export function globMatch(glob: string, repoPath: string): boolean {
  const normalized = normalizeRepoPath(repoPath);
  if (normalized === null) return false;
  return globToRegExp(glob).test(normalized);
}

/**
 * Classify paths against the manifest's protected rules. `deny` wins over
 * `plan_only`; an `allow` entry exempts a path from that one rule only.
 * Paths that escape the repo are always denied.
 */
export function evaluatePaths(paths: string[], rules: ProtectedRule[]): PathEvaluation {
  const denied: PathFinding[] = [];
  const planOnly: PathFinding[] = [];
  const seen = new Set<string>();
  for (const raw of paths) {
    const normalized = normalizeRepoPath(raw);
    if (normalized === null) {
      if (raw.trim()) denied.push({ path: raw, reason: "Path is absolute or escapes the repository." });
      continue;
    }
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    let denyReason: string | null = null;
    let planReason: string | null = null;
    for (const rule of rules) {
      if (!globToRegExp(rule.glob).test(normalized)) continue;
      if (rule.allow?.some((a) => globToRegExp(a).test(normalized))) continue;
      if (rule.action === "deny") {
        denyReason ??= rule.reason;
      } else {
        planReason ??= rule.reason;
      }
    }
    if (denyReason !== null) {
      denied.push({ path: normalized, reason: denyReason });
    } else if (planReason !== null) {
      planOnly.push({ path: normalized, reason: planReason });
    }
  }
  return { denied, planOnly };
}

/** Split a command into words, honouring simple single/double quotes. */
export function tokenizeCommand(command: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let hasToken = false;
  for (const ch of command) {
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken || current) tokens.push(current);
      current = "";
      hasToken = false;
      continue;
    }
    current += ch;
  }
  if (hasToken || current) tokens.push(current);
  return tokens;
}

/** Characters that only make sense to a shell. We never run a shell, so refuse them outright. */
const SHELL_SYNTAX = /[|&;<>`$(){}]|\n/;

function containsSequence(haystack: string[], needle: string[]): boolean {
  if (needle.length === 0 || needle.length > haystack.length) return false;
  outer: for (let i = 0; i <= haystack.length - needle.length; i += 1) {
    for (let j = 0; j < needle.length; j += 1) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return true;
  }
  return false;
}

/**
 * Lower-cased words with quoted arguments re-split (so `sh -c "git push"` is
 * seen as `sh -c git push`) and path-qualified binaries reduced to their
 * basename (so `/bin/rm` matches `rm`).
 */
function commandWords(command: string): string[] {
  return tokenizeCommand(command)
    .flatMap((w) => w.split(/\s+/))
    .filter(Boolean)
    .map((w) => (w.includes("/") && !w.startsWith("-") ? path.posix.basename(w) : w).toLowerCase());
}

const LONG_FLAG_ALIASES: Record<string, string> = { "--recursive": "r", "--force": "f" };
const GIT_VALUE_OPTIONS = new Set(["-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--super-prefix", "--config-env"]);

interface SplitCommand {
  positional: string[];
  flags: Set<string>;
}

/**
 * Separate words from options so equivalent spellings compare equal:
 * `git -C dir --bare push` has positional `git push`, and `rm -rfv`, `rm -r -f`
 * and `rm --recursive --force` all carry the flags r and f. Value-taking git
 * global options consume their argument.
 */
function splitCommand(words: string[]): SplitCommand {
  const positional: string[] = [];
  const flags = new Set<string>();
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i]!;
    const afterGit = positional[positional.length - 1] === "git";
    if (afterGit && GIT_VALUE_OPTIONS.has(w)) {
      i += 1;
      continue;
    }
    if (/^-[a-z]+$/i.test(w)) {
      for (const c of w.slice(1)) flags.add(c);
      continue;
    }
    if (w.startsWith("--") && w.length > 2) {
      flags.add(LONG_FLAG_ALIASES[w] ?? w);
      continue;
    }
    positional.push(w);
  }
  return { positional, flags };
}

function matchesDeny(words: string[], needle: string[]): boolean {
  if (containsSequence(words, needle)) return true;
  const cmd = splitCommand(words);
  const deny = splitCommand(needle);
  if (!deny.positional.length || ![...deny.flags].every((flag) => cmd.flags.has(flag))) return false;
  let matched = 0;
  for (const word of cmd.positional) {
    if (word === deny.positional[matched] && ++matched === deny.positional.length) return true;
  }
  return false;
}

const INLINE_INTERPRETER_FLAGS = [
  { binary: /^(?:sh|bash|dash|ash|zsh|ksh|fish)$/, inline: /^(?:-[a-z]*c|--command(?:=|$))/, takesValue: /^[+-][oO]$/ },
  { binary: /^(?:python(?:\d+(?:\.\d+)?)?|pypy\d?)$/, inline: /^-[a-z]*c/, takesValue: /^-[WX]$/ },
  {
    binary: /^(?:node|nodejs|bun)$/,
    inline: /^(?:-[a-z]*[ep]|--(?:eval|print)(?:=|$))/,
    takesValue: /^(?:-r|-C|--(?:require|import|conditions|loader|experimental-loader))$/
  },
  { binary: /^(?:ruby|perl)$/, inline: /^-[a-z]*e/, takesValue: /^-[Ir]$/ },
  { binary: /^php$/, inline: /^-[a-z]*r/, takesValue: /^-[cdz]$/ }
];

function usesInlineInterpreter(tokens: string[]): boolean {
  for (const [i, token] of tokens.entries()) {
    const binary = path.posix.basename(token).toLowerCase();
    const interpreter = INLINE_INTERPRETER_FLAGS.find((entry) => entry.binary.test(binary));
    if (!interpreter) continue;
    for (let j = i + 1; j < tokens.length; j += 1) {
      const arg = tokens[j]!;
      if (interpreter.inline.test(arg)) return true;
      if (interpreter.takesValue.test(arg)) j += 1;
      else if (arg === "--" || !arg.startsWith("-")) break;
    }
  }
  return false;
}

/**
 * Reject denied words in order even when other arguments occur between them.
 * Verification profiles can run scripts by path. Inline interpreter code and
 * shell syntax are refused.
 */
export function checkCommandAllowed(command: string, denyCommands: string[]): { allowed: boolean; reason?: string } {
  const trimmed = command.trim();
  if (!trimmed) return { allowed: false, reason: "Empty command." };
  const words = commandWords(trimmed);
  for (const entry of denyCommands) {
    const needle = commandWords(entry.trim());
    if (matchesDeny(words, needle)) {
      return { allowed: false, reason: `Command matches denied pattern "${entry.trim()}".` };
    }
  }
  if (SHELL_SYNTAX.test(trimmed)) {
    return { allowed: false, reason: "Command uses shell syntax (pipes, redirects, chaining or substitution), which the factory never runs." };
  }
  if (usesInlineInterpreter(tokenizeCommand(trimmed))) {
    return { allowed: false, reason: "Command uses an inline interpreter flag. Specify a script file instead." };
  }
  return { allowed: true };
}
