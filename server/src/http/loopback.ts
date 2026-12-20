import { timingSafeEqual } from "node:crypto";
import type { RequestHandler } from "express";
import { FactoryHttpError } from "./errors.js";

export const MIN_API_TOKEN_LENGTH = 24;

export function isLoopback(host: string): boolean {
  return ["127.0.0.1", "localhost", "::1"].includes(host.trim().toLowerCase());
}

export function isLoopbackHostHeader(host: string | undefined): boolean {
  return !!host && /^(?:127\.0\.0\.1|localhost|\[::1\])(?::[0-9]{1,5})?$/i.test(host);
}

export interface RemoteAccess {
  token: string;
}

/**
 * Remote mode requires a bearer token even when a reverse proxy forwards to
 * loopback. A non-loopback bind also requires explicit remote mode.
 */
export function resolveBindPolicy(
  host: string, env: NodeJS.ProcessEnv
): { ok: true; remote: RemoteAccess | null } | { ok: false; reason: string } {
  if (env.INFINITE_ARMS_ALLOW_REMOTE !== "1") {
    if (isLoopback(host)) return { ok: true, remote: null };
    return {
      ok: false,
      reason: `Refusing to bind Infinite Arms to non-loopback host "${host}". ` +
        `Set INFINITE_ARMS_ALLOW_REMOTE=1 and INFINITE_ARMS_API_TOKEN (${MIN_API_TOKEN_LENGTH}+ characters) to allow remote access.`
    };
  }
  const token = env.INFINITE_ARMS_API_TOKEN?.trim() ?? "";
  if (token.length < MIN_API_TOKEN_LENGTH || /\s/.test(token)) {
    return {
      ok: false,
      reason: `Remote access needs INFINITE_ARMS_API_TOKEN with at least ${MIN_API_TOKEN_LENGTH} characters and no whitespace.`
    };
  }
  return { ok: true, remote: { token } };
}

function tokenMatches(expected: string, supplied: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(supplied, "utf8");
  // Compare equal-length buffers so the timing does not reveal the token length.
  const same = timingSafeEqual(a, b.length === a.length ? b : Buffer.alloc(a.length));
  return same && b.length === a.length;
}

/** Requires `Authorization: Bearer <token>` on every request it guards. Mount it under /api. */
export function requireBearer(remote: RemoteAccess): RequestHandler {
  return (req, res, next) => {
    if ((req.method === "GET" || req.method === "HEAD") && req.path === "/health") {
      next();
      return;
    }
    const match = /^Bearer\s+(\S+)\s*$/i.exec(req.get("authorization") ?? "");
    if (!match || !tokenMatches(remote.token, match[1]!)) {
      res.set("WWW-Authenticate", 'Bearer realm="infinite-arms"');
      next(new FactoryHttpError(401, "unauthorized", "Send a valid Infinite Arms API token."));
      return;
    }
    next();
  };
}

/**
 * INFINITE_ARMS_TRUST_PROXY tells Express how many proxy hops (a number) or which proxy
 * addresses (loopback, linklocal, uniquelocal or a CIDR list) to trust for X-Forwarded-For,
 * so per-client rate limits key on the real client address behind a reverse proxy.
 * Unset (the default) trusts no proxy header, so a client cannot spoof its address.
 */
export function parseTrustProxy(env: NodeJS.ProcessEnv): number | string | undefined {
  const raw = env.INFINITE_ARMS_TRUST_PROXY?.trim();
  if (!raw || /^(?:0|false|off|no)$/i.test(raw)) return undefined;
  if (/^\d{1,2}$/.test(raw)) return Number(raw);
  if (/^(?:true|on|yes)$/i.test(raw)) {
    throw new Error("INFINITE_ARMS_TRUST_PROXY=true would trust any X-Forwarded-For value. Use a hop count or proxy addresses.");
  }
  return raw;
}
