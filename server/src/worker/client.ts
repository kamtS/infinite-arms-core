import { homedir } from "node:os";
import type {
  ArtifactName,
  CardKind,
  MaxPlanSize,
  ProtectedRule,
  RouteConfig,
  RunStatus,
  VerifyProfile
} from "@infinite-arms/shared";
import { redactPrivatePaths, sanitizeOutput } from "../redact.js";

const PROTOCOL = 1;
const TIMEOUT_MS = 30_000;

export type WorkerPhase = "planning" | "building" | "verifying" | "reviewing";

export interface WorkerAssignment {
  runId: string;
  leaseId: string;
  leaseExpiresAt: string;
  mode: "full" | "plan" | "build";
  dryRun: boolean;
  publishPr?: boolean;
  branch: string;
  phases: WorkerPhase[];
  product: { slug: string; repo?: string; baseRef: string; baseSha: string };
  card: { id: string; boardId: string; kind: CardKind; title: string; body: string; paths: string[] };
  approvedPlan: { runId: string; sha256: string; content: string } | null;
  route: RouteConfig;
  rules: {
    protected: ProtectedRule[];
    denyCommands: string[];
    verify: VerifyProfile[];
    boardVerify?: string[];
    maxPlanSize?: MaxPlanSize;
  };
}

export interface WorkerEvent { role: string; stream: string; text: string; at?: string }

export interface WorkerResult {
  resultId: string;
  status: Extract<RunStatus, "planned" | "pr_ready" | "failed" | "blocked">;
  verdict?: "PASS" | "FAIL" | null;
  headSha?: string | null;
  baseSha: string;
  error?: string | null;
  approvedPlanSha256?: string | null;
  changed?: string[];
  branchPushed?: boolean;
}

/** A non-2xx reply from the coordinator. `code` is the API error code, such as `lease_lost` or `stale_result`. */
export class WorkerApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly detail: Record<string, unknown> = {}) {
    super(message);
    this.name = "WorkerApiError";
  }
  /** The lease is gone. The worker must stop the run and discard unpublished work. */
  get leaseLost() { return this.status === 409 && this.code === "lease_lost"; }
}

export interface WorkerClientOptions {
  baseUrl: string;
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}

async function call<T>(
  options: WorkerClientOptions,
  method: "GET" | "POST",
  path: string,
  token: string | null,
  body?: object,
  signal?: AbortSignal
): Promise<T | null> {
  const doFetch = options.fetch ?? fetch;
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const combinedSignal = signal ? AbortSignal.any([timeout, signal]) : timeout;
  const response = await doFetch(new URL(`/api/worker/v1${path}`, options.baseUrl), {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: combinedSignal
  });
  if (response.status === 204) return null;
  const payload = await response.json().catch(() => ({})) as Record<string, any>;
  if (!response.ok) {
    // Most errors are { error: message, code }; seq_gap nests { error: { code, message, lastSeq } }.
    const nested = payload.error && typeof payload.error === "object" ? payload.error : null;
    const { code, message, ...detail } = nested ?? { code: payload.code, message: payload.error };
    throw new WorkerApiError(response.status, String(code ?? "error"), String(message ?? response.statusText), detail);
  }
  return payload as T;
}

/** Exchange a single-use enrolment token for a worker ID and long-lived token. Store the token in a local secret store. */
export async function enrolWorker(
  options: WorkerClientOptions, enrolmentToken: string, name: string, capabilities: Record<string, unknown>
): Promise<{ workerId: string; token: string }> {
  const out = await call<{ workerId: string; token: string }>(
    options, "POST", "/enrol", null, { token: enrolmentToken, name, capabilities: { protocol: PROTOCOL, ...capabilities } }
  );
  return { workerId: out!.workerId, token: out!.token };
}

/**
 * Authenticated worker-side client for protocol 1. Everything sent to the coordinator is
 * redacted first (the coordinator redacts again), so provider credentials never leave this machine.
 */
export function createWorkerClient(options: WorkerClientOptions, workerId: string, token: string) {
  const home = options.env?.HOME?.trim() || options.env?.USERPROFILE?.trim() || homedir();
  const clean = (text: string) => {
    let out = sanitizeOutput(text, options.env);
    if (token.length >= 6) out = out.replaceAll(token, "[redacted]");
    return redactPrivatePaths(out, { home });
  };
  const run = (id: string) => `/runs/${encodeURIComponent(id)}`;
  return {
    heartbeat: (capabilities: Record<string, unknown>, activeRunIds: string[] = []) =>
      call<{ lastHeartbeatAt: string; cancelRunIds: string[] }>(
        options, "POST", "/heartbeat", token, { workerId, capabilities: { protocol: PROTOCOL, ...capabilities }, activeRunIds }
      ).then((out) => out!),
    /** Returns one assignment, or null when no run is available for this worker. */
    claim: (signal?: AbortSignal) => call<WorkerAssignment>(options, "POST", "/claim", token, { workerId }, signal),
    control: (runId: string, leaseId: string) =>
      call<{ cancel: boolean; leaseExpiresAt: string }>(
        options, "GET", `${run(runId)}/control?leaseId=${encodeURIComponent(leaseId)}`, token
      ).then((out) => out!),
    uploadArtifact: (runId: string, leaseId: string, name: ArtifactName, content: string) =>
      call<{ bytes: number; cancel: boolean }>(
        options, "POST", `${run(runId)}/artifacts/${name}`, token, { leaseId, content: clean(content) }
      ).then((out) => out!),
    /** On `seq_gap` the error detail carries `lastSeq`; resend from the next sequence. */
    progress: (runId: string, leaseId: string, seq: number, events: WorkerEvent[], status?: RunStatus) =>
      call<{ lastSeq: number; cancel: boolean }>(options, "POST", `${run(runId)}/progress`, token, {
        leaseId, seq, events: events.map((event) => ({ ...event, text: clean(event.text) })), ...(status ? { status } : {})
      }).then((out) => out!),
    /** Safe to retry with the same `resultId`: the coordinator records it once. */
    result: (runId: string, leaseId: string, result: WorkerResult) =>
      call<{ recorded: boolean; status: RunStatus; prUrl?: string | null }>(options, "POST", `${run(runId)}/result`, token, {
        ...result, leaseId, error: result.error ? clean(result.error) : result.error
      }).then((out) => out!)
  };
}

export type WorkerClient = ReturnType<typeof createWorkerClient>;
