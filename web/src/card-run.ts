import { useCallback, useEffect, useRef, useState } from "react";
import { isActiveRunStatus } from "@infinite-arms/shared";
import type { Card, Run, RunArtifacts } from "@infinite-arms/shared";
import { api, errorMessage } from "./api";

export function latestRun(runs: Run[]): Run | null {
  const ordered = [...runs].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return ordered.find((run) => isActiveRunStatus(run.status)) ?? ordered[0] ?? null;
}

export function defaultUseRemote(opts: {
  workersEnabled: boolean;
  demo: boolean;
  checkoutExists: boolean;
}): boolean {
  return Boolean(opts.workersEnabled && !opts.demo && !opts.checkoutExists);
}

export function runControls(card: Card, opts: {
  active: boolean;
  demo: boolean;
  checkoutExists: boolean;
  requirePlanApproval: boolean;
  remote?: boolean;
}) {
  const planBlock = opts.active
    ? "A run is already going."
    : !opts.demo && !opts.remote && !opts.checkoutExists ? "The checkout folder is missing." : null;
  const needsPlan = opts.requirePlanApproval && card.planApproval !== "approved";
  const runBlock = planBlock ?? (needsPlan
    ? card.planApproval === "none" ? "Generate a plan first." : "Review and approve the plan in Artifacts before you start a run."
    : null);
  return { planBlock, runBlock };
}

export function useCardRun(cardId: string, onCard: (card: Card) => void) {
  const [latest, setLatest] = useState<Run | null>(null);
  const [files, setFiles] = useState<{ runId: string; artifacts: RunArtifacts } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const request = useRef(0);
  const onCardRef = useRef(onCard);
  onCardRef.current = onCard;

  const refresh = useCallback(async () => {
    const id = ++request.current;
    try {
      const detail = await api.card(cardId);
      if (id !== request.current) return;
      const run = latestRun(detail.runs);
      onCardRef.current(detail.card);
      setLatest(run);
      setError(null);
      if (run) {
        const result = await api.run(run.id);
        if (id === request.current) {
          setLatest(result.run);
          setFiles({ runId: run.id, artifacts: result.artifacts });
        }
      }
    } catch (err) {
      if (id === request.current) setError(errorMessage(err));
    } finally {
      if (id === request.current) setLoading(false);
    }
  }, [cardId]);

  useEffect(() => {
    void refresh();
    return () => { request.current++; };
  }, [refresh]);

  const active = latest && isActiveRunStatus(latest.status) ? latest : null;
  // Client view has no terminal. Keep its status live and recover from
  // dropped event streams without reconnecting the terminal on each poll.
  useEffect(() => {
    if (!active) return;
    const timer = window.setTimeout(() => void refresh(), 10_000);
    return () => window.clearTimeout(timer);
  }, [active, refresh]);

  const artifacts = files?.runId === latest?.id ? files?.artifacts ?? null : null;
  return { active, latest, artifacts, loading, error, refresh };
}
