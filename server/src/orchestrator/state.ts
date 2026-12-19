import type { Card, ColumnId, FactoryManifest, RouteRole, Run, RunStatus } from "@infinite-arms/shared";
import type { FactoryStore, ProviderRegistry } from "../contracts.js";
import type { BundledCard } from "./prompts.js";

export class OrchestratorError extends Error {
  constructor(message: string, readonly code: string, readonly status: number) {
    super(message);
    this.name = "OrchestratorError";
  }
}

export class Halt extends Error {
  constructor(readonly status: "blocked" | "failed", message: string) {
    super(message);
  }
}

export interface RunState {
  run: Run;
  /** Immutable scope captured when the run was reserved. */
  readonly card: Card;
  manifest: FactoryManifest;
  publishPr: boolean;
  demo: boolean;
  runDir: string;
  controller: AbortController;
  linked: string[];
  plan: string;
  bundledCards: BundledCard[];
  changed: string[];
  stat: string;
  verification: string;
  verdict: "PASS" | "FAIL" | null;
  prUrl: string | null;
  publishNote: string | null;
}

export interface RunServices {
  store: FactoryStore;
  providers: ProviderRegistry;
  env: NodeJS.ProcessEnv;
  log(runId: string, role: RouteRole | "factory", text: string, stream?: "stdout" | "stderr"): void;
  setStatus(state: RunState, status: RunStatus, message: string): void;
  moveCard(state: RunState, column: ColumnId): Promise<void>;
}

export function checkCancelled(state: RunState): void {
  if (state.controller.signal.aborted) throw new Halt("failed", "Cancelled.");
}

export function kindPrefix(kind: Card["kind"]): string {
  return kind === "bug" ? "fix" : kind === "feature" ? "feat" : "chore";
}
