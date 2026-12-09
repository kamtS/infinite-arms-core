#!/usr/bin/env node
/**
 * Public repository hygiene & secret-scanning gate for Infinite Arms Core.
 *
 * Scans every tracked and non-ignored text file (including itself; skipping
 * node_modules, dist, data, .git, and lockfiles) for:
 *  - hardcoded secret tokens (API keys, GitHub tokens, Resend keys, etc.)
 *  - hardcoded local workstation home paths (/Users/<name>/, /home/<name>/)
 *  - optional external private denylist patterns via --denylist <file> or
 *    PUBLIC_CHECK_DENYLIST=<file> (one regex or literal per line, kept outside
 *    the public repository).
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

const SKIP_DIRS = new Set(["node_modules", "dist", "data", ".git"]);
const SKIP_FILES = new Set(["package-lock.json"]);
const BINARY_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico",
  ".woff", ".woff2", ".ttf", ".eot", ".pdf", ".zip",
  ".tar", ".gz", ".sqlite", ".sqlite3", ".db", ".bin"
]);

// Generic public-repo hygiene rules (never put private/client identifiers in this file).
const HYGIENE_PATTERNS = [
  {
    id: "local-path",
    label: "hardcoded-user-home-path",
    re: /(?:\/Users\/(?!you\b|yourname\b|username\b|alice\b|bob\b|example\b)[A-Za-z0-9._-]+\/|\/home\/(?!you\b|yourname\b|username\b|node\b|runner\b|ubuntu\b|example\b)[A-Za-z0-9._-]+\/)/g
  }
];

const SECRET_PATTERNS = [
  { id: "secret-token", label: "sk-live", re: /\bsk-live-[A-Za-z0-9_-]{8,}/g },
  { id: "secret-token", label: "sk_live", re: /\bsk_live_[A-Za-z0-9_-]{8,}/g },
  { id: "secret-token", label: "ghp", re: /\bghp_[A-Za-z0-9_-]{12,}/g },
  { id: "secret-token", label: "gho", re: /\bgho_[A-Za-z0-9_-]{12,}/g },
  { id: "secret-token", label: "github_pat", re: /\bgithub_pat_[A-Za-z0-9_-]{12,}/g },
  { id: "secret-token", label: "whsec", re: /\bwhsec_[A-Za-z0-9_-]{12,}/g },
  { id: "secret-token", label: "resend", re: /\bre_[A-Za-z0-9_-]{16,}/g }
];

function loadExternalDenylist() {
  const flagIdx = process.argv.indexOf("--denylist");
  const listPath =
    (flagIdx >= 0 ? process.argv[flagIdx + 1] : undefined) || process.env.PUBLIC_CHECK_DENYLIST;
  if (!listPath) return [];
  const raw = readFileSync(listPath, "utf8");
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"))
    .map((term, idx) => ({
      id: "denylist",
      label: `rule-${idx + 1}`,
      re: new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi")
    }));
}

function toPosix(relPath) {
  return relPath.split(path.sep).join("/");
}

function shouldSkipRelPath(relPosix) {
  if (!relPosix || SKIP_FILES.has(relPosix)) return true;
  const parts = relPosix.split("/");
  if (parts.some((part) => SKIP_DIRS.has(part))) return true;
  if (path.basename(relPosix) === "package-lock.json") return true;
  if (BINARY_EXTENSIONS.has(path.extname(relPosix).toLowerCase())) return true;
  return false;
}

function listViaGit() {
  if (!existsSync(path.join(REPO_ROOT, ".git"))) return null;
  try {
    const raw = execFileSync(
      "git",
      ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        maxBuffer: 32 * 1024 * 1024
      }
    );
    return raw
      .split("\0")
      .filter(Boolean)
      .map(toPosix)
      .filter((rel) => !shouldSkipRelPath(rel))
      .filter((rel) => {
        try {
          return statSync(path.join(REPO_ROOT, rel)).isFile();
        } catch {
          return false;
        }
      });
  } catch {
    return null;
  }
}

function walkFilesystem(dir, acc = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walkFilesystem(path.join(dir, entry.name), acc);
      continue;
    }
    if (!entry.isFile()) continue;
    const full = path.join(dir, entry.name);
    const relPosix = toPosix(path.relative(REPO_ROOT, full));
    if (shouldSkipRelPath(relPosix)) continue;
    if (relPosix.startsWith("configs/") && relPosix.endsWith(".factory.config.json")) continue;
    const base = path.basename(relPosix);
    if (base === ".env" || (base.startsWith(".env.") && base !== ".env.example")) continue;
    acc.push(relPosix);
  }
  return acc;
}

function isBinaryBuffer(buf) {
  const sampleLen = Math.min(buf.length, 8192);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function isRedactionTestFile(relPosix, content) {
  if (!relPosix.startsWith("tests/")) return false;
  if (!/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(relPosix)) return false;
  return /\b(?:redact|redactTokens|sanitizeOutput)\b/i.test(content);
}

function maskSecret(token) {
  const idx = Math.max(token.indexOf("_"), token.indexOf("-"));
  const prefix = idx > 0 ? token.slice(0, idx + 1) : token.slice(0, 4);
  return `${prefix}[redacted]`;
}

function scanFile(relPosix, extraRules) {
  const fullPath = path.join(REPO_ROOT, relPosix);
  const buf = readFileSync(fullPath);
  if (isBinaryBuffer(buf)) return [];

  const content = buf.toString("utf8");
  const lines = content.split(/\r?\n/);
  const skipSecrets = isRedactionTestFile(relPosix, content);
  const findings = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const lineNum = i + 1;

    for (const rule of [...HYGIENE_PATTERNS, ...extraRules]) {
      rule.re.lastIndex = 0;
      const match = rule.re.exec(line);
      if (match) {
        findings.push({
          file: relPosix,
          line: lineNum,
          rule: `${rule.id}:${rule.label}`,
          excerpt: "[matched hygiene rule]"
        });
      }
    }

    if (!skipSecrets) {
      for (const rule of SECRET_PATTERNS) {
        rule.re.lastIndex = 0;
        const match = rule.re.exec(line);
        if (match) {
          findings.push({
            file: relPosix,
            line: lineNum,
            rule: `${rule.id}:${rule.label}`,
            excerpt: maskSecret(match[0])
          });
        }
      }
    }
  }

  return findings;
}

function main() {
  const extraRules = loadExternalDenylist();
  const files = (listViaGit() ?? walkFilesystem(REPO_ROOT)).sort();
  const findings = [];

  for (const relPosix of files) {
    findings.push(...scanFile(relPosix, extraRules));
  }

  if (findings.length > 0) {
    console.error(
      `check-public-clean: FAILED (${findings.length} finding${findings.length === 1 ? "" : "s"} across ${files.length} files)`
    );
    for (const f of findings) {
      console.error(`  ${f.file}:${f.line}  [${f.rule}]  ${f.excerpt}`);
    }
    process.exit(1);
  }

  console.log(`check-public-clean: PASS (scanned ${files.length} files, 0 findings)`);
}

main();
