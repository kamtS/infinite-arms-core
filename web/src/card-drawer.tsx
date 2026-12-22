import { useEffect, useState } from "react";
import { CARD_KINDS, COLUMN_IDS, PRIORITIES } from "@infinite-arms/shared";
import type {
  Card,
  CardKind,
  ColumnId,
  MaxPlanSize,
  Priority,
  ProviderHealth,
  ProviderId,
  RouteConfig
} from "@infinite-arms/shared";
import { api, errorMessage } from "./api";
import {
  columnLabel,
  fallbackProviderLabel,
  kindLabel,
  priorityLabel,
  remoteRunSummary,
  roleLabel,
  runStatusLabel,
  sameUnderlyingVendor,
  verdictLabel
} from "./copy";
import { Banner, Dialog } from "./dialog";
import { summarizeCardBody } from "./summary";
import { Terminal } from "./terminal";
import { defaultUseRemote, runControls, useCardRun } from "./card-run";
import { RunArtifactsPanel } from "./run-artifacts";
import { ROLES, RouteFields, normalizeRoute } from "./route-fields";

export function CardDrawer({
  card,
  clientView,
  demo,
  checkoutExists,
  workersEnabled = false,
  requirePlanApproval,
  maxPlanSize,
  providers,
  onClose,
  onCard
}: {
  card: Card;
  clientView: boolean;
  demo: boolean;
  checkoutExists: boolean;
  workersEnabled?: boolean;
  requirePlanApproval: boolean;
  maxPlanSize?: MaxPlanSize;
  providers: ProviderHealth[];
  onClose: () => void;
  onCard: (card: Card) => void;
}) {
  const [title, setTitle] = useState(card.title);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [dryRun, setDryRun] = useState(true);
  const [remoteOverride, setRemoteOverride] = useState<boolean | null>(null);
  const { active, latest, artifacts, loading, refresh, error: loadError } = useCardRun(card.id, onCard);
  const remoteSummary = latest ? remoteRunSummary(latest) : null;
  const disabled = busy || loading || Boolean(loadError);
  const useRemote = workersEnabled && !demo
    ? (remoteOverride ?? defaultUseRemote({ workersEnabled, demo, checkoutExists }))
    : false;
  const { runBlock, planBlock } = runControls(card, {
    active: Boolean(active), demo, checkoutExists, requirePlanApproval, remote: useRemote
  });

  useEffect(() => { setTitle(card.title); }, [card.title]);

  async function run(action: () => Promise<unknown>, reloadRun = true) {
    setBusy(true);
    setError(null);
    try {
      await action();
      if (reloadRun) await refresh();
      return true;
    } catch (err) {
      setError(errorMessage(err));
      setTitle(card.title);
      await refresh();
      return false;
    } finally {
      setBusy(false);
    }
  }

  function patch(body: Parameters<typeof api.updateCard>[1]) {
    return run(async () => {
      const updated = await api.updateCard(card.id, body);
      onCard(updated);
    }, false);
  }

  return (
    <Dialog
      className="drawer wide"
      title={title || "Card"}
      hideTitle
      busy={busy}
      heading={
        <input
          className="title-input"
          disabled={disabled || Boolean(active)}
          aria-label="Title"
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          onBlur={() => {
            const next = title.trim();
            if (!next || next === card.title) {
              setTitle(card.title);
              return;
            }
            void patch({ title: next });
          }}
        />
      }
      onClose={onClose}
    >
      {loading ? <p className="hint">Loading the card…</p> : null}
      <Banner message={error ?? loadError ?? card.latestError ?? null} />
      {loadError ? <button type="button" onClick={() => void refresh()}>Retry</button> : null}
      <div className="stack">
        {clientView ? <p className="summary-block">{summarizeCardBody(card.body) || "No summary yet."}</p> : null}
        {card.support ? (
          <div className="summary-block">
            <strong>Support triage:</strong> {card.support.triageReason}
            {card.support.routes.length > 0 ? ` · Routes: ${card.support.routes.join(", ")}` : ""}
          </div>
        ) : null}
        <div className="split">
          <label className="field">
            Column
            <select
              disabled={disabled}
              value={card.column}
              onChange={(event) => void patch({ column: event.target.value as ColumnId })}
            >
              {COLUMN_IDS.map((id) => (
                <option key={id} value={id}>
                  {columnLabel(id, clientView)}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            Priority
            <select
              disabled={disabled}
              value={card.priority}
              onChange={(event) => void patch({ priority: event.target.value as Priority })}
            >
              {PRIORITIES.map((item) => (
                <option key={item} value={item}>
                  {priorityLabel(item)}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            Kind
            <select
              disabled={disabled || Boolean(active)}
              value={card.kind}
              onChange={(event) => void patch({ kind: event.target.value as CardKind })}
            >
              {CARD_KINDS.filter((item) => item === card.kind || !(clientView && item === "chore")).map((item) => (
                <option key={item} value={item}>
                  {kindLabel(item)}
                </option>
              ))}
            </select>
          </label>
        </div>

        {card.issue ? (
          <p>
            <a href={card.issue.url} target="_blank" rel="noreferrer">
              #{card.issue.number}
            </a>
            {card.issue.state === "closed" ? <span className="hint"> Closed</span> : null}
          </p>
        ) : (
          <div className="stack tight">
            <button
              type="button"
              onClick={() => void run(async () => api.publishCard(card.id))}
              disabled={disabled || demo}
            >
              Open GitHub issue
            </button>
            {demo ? <p className="hint">Demo mode keeps this on the server.</p> : null}
          </div>
        )}

        {!clientView && card.labelSync === "skipped-missing" ? (
          <p className="hint">Some labels are not on the repository, so they were left unchanged.</p>
        ) : null}

        {clientView ? null : (
          <section className="stack">
            <h3>Plan and build</h3>
            <div className="actions-row">
              <button
                type="button"
                onClick={() =>
                  void run(() =>
                    api.startRun(card.id, {
                      mode: "plan",
                      dryRun: true,
                      publishPr: false,
                      ...(useRemote ? { remote: true } : {})
                    })
                  )
                }
                disabled={disabled || Boolean(planBlock)}
              >
                Generate plan
              </button>
              <button
                type="button"
                className="primary"
                onClick={() =>
                  void run(() =>
                    api.startRun(card.id, {
                      mode: card.planApproval === "approved" ? "build" : "full",
                      dryRun: demo || dryRun,
                      publishPr: !demo && !dryRun,
                      ...(useRemote ? { remote: true } : {})
                    })
                  )
                }
                disabled={disabled || Boolean(runBlock)}
              >
                Start run
              </button>
              {active ? (
                <button type="button" onClick={() => void run(() => api.cancelRun(active.id))} disabled={busy}>
                  Cancel run
                </button>
              ) : null}
            </div>
            <label className="check">
              <input
                type="checkbox"
                disabled={demo || disabled || Boolean(active)}
                checked={dryRun}
                onChange={(event) => setDryRun(event.target.checked)}
              />
              Dry run (PR preview only)
            </label>
            {workersEnabled && !demo ? (
              <label className="check">
                <input
                  type="checkbox"
                  disabled={disabled || Boolean(active)}
                  checked={useRemote}
                  onChange={(event) => setRemoteOverride(event.target.checked)}
                />
                Run on remote worker
              </label>
            ) : null}
            {runBlock ? <p className="hint">{runBlock}</p> : null}
            {latest ? (
              <p className="hint">
                Latest run: {runStatusLabel(latest.status)}
                {!active && latest.status === "planned" && card.planApproval === "pending"
                  ? " — review the Plan Card below, then click Approve plan."
                  : !active && latest.status === "planned" && card.planApproval === "approved"
                    ? " — approved. Click Start run to build."
                    : ""}
              </p>
            ) : null}
            {remoteSummary ? (
              <p className="hint">{remoteSummary}</p>
            ) : null}
          </section>
        )}

        {clientView || !latest ? null : (
          <section className={active ? "stack" : "stack run-log"}>
            <h3>{active ? "Live terminal" : "Run log"}</h3>
            <Terminal key={latest.id} runId={latest.id} onDone={active ? refresh : undefined} />
          </section>
        )}

        {clientView || !latest ? null : (
          <RunArtifactsPanel
            key={latest.id}
            card={card}
            run={latest}
            artifacts={artifacts}
            busy={disabled || Boolean(active)}
            maxPlanSize={maxPlanSize}
            onApprove={(body) => void patch(body)}
            onSplit={() => run(async () => {
              for (const child of await api.splitCard(card.id)) onCard(child);
            }, false)}
            onGrantException={(planRunId, grantedBy) => run(async () => {
              onCard(await api.grantSizeException(card.id, { planRunId, grantedBy }));
            }, false)}
            onWithdrawException={() => run(async () => {
              onCard(await api.withdrawSizeException(card.id));
            }, false)}
          />
        )}

        {latest && (latest.mode !== "plan" || latest.verdict) ? (
          <section className="stack tight">
            <h3>{clientView ? "Review" : "Critic"}</h3>
            <span className={verdictClass(latest.verdict)}>
              {verdictLabel(latest.verdict, clientView)}
            </span>
          </section>
        ) : null}

        {card.prUrl || (latest && latest.mode !== "plan") ? (
          <section className="stack tight">
            <h3>{clientView ? "Change" : "Pull request"}</h3>
            {card.prUrl ? (
              <a href={card.prUrl} target="_blank" rel="noreferrer">
                {clientView ? "Change" : "Open pull request"}
              </a>
            ) : latest?.status === "pr_ready" && (demo || latest.dryRun) ? (
              <p>{demo ? "Demo run" : "Dry run"}, no pull request.</p>
            ) : (
              <p className="hint">No pull request yet.</p>
            )}
          </section>
        ) : null}

        {clientView ? null : (
          <RouteEditor
            route={card.route}
            providers={providers}
            disabled={disabled || Boolean(active)}
            disabledReason={active ? "A run is already going." : null}
            onSave={(route) => patch({ route })}
          />
        )}

        {!clientView && card.body ? <pre className="notes">{card.body}</pre> : null}
        {!clientView && card.paths.length > 0 ? (
          <section className="stack tight">
            <h3>Paths</h3>
            <ul className="paths">
              {card.paths.map((path) => (
                <li key={path}>
                  <code>{path}</code>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </div>
    </Dialog>
  );
}

function RouteEditor({
  route,
  providers,
  disabled,
  disabledReason,
  onSave
}: {
  route: RouteConfig;
  providers: ProviderHealth[];
  disabled: boolean;
  disabledReason: string | null;
  onSave: (route: RouteConfig) => Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(route);
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    setDraft(route);
  }, [route]);

  function labelFor(id: ProviderId): string {
    return providers.find((provider) => provider.id === id)?.label ?? fallbackProviderLabel(id);
  }

  async function save() {
    const next = normalizeRoute(draft);
    if (sameUnderlyingVendor(next)) {
      setLocalError("The critic has to be a different vendor from the builder.");
      return;
    }
    setLocalError(null);
    if (await onSave(next)) setOpen(false);
  }

  return (
    <section className="stack operator-only">
      <h3>Route</h3>
      <p>
        {ROLES.map((role, index) => (
          <span key={role}>
            {index > 0 ? " · " : null}
            {roleLabel(role)} {labelFor(route[role].provider)}
          </span>
        ))}
      </p>
      <button type="button" onClick={() => setOpen((value) => !value)} disabled={disabled}>
        {open ? "Hide route" : "Change route"}
      </button>
      {disabledReason ? <p className="hint">{disabledReason}</p> : null}
      {open ? (
        <div className="stack">
          <RouteFields route={draft} providers={providers} disabled={disabled} onChange={setDraft} />
          <Banner message={localError} />
          <button type="button" onClick={() => void save()} disabled={disabled}>
            Save route
          </button>
        </div>
      ) : null}
    </section>
  );
}

function verdictClass(verdict: "PASS" | "FAIL" | null): string {
  if (verdict === "PASS") return "pill pill-pass";
  if (verdict === "FAIL") return "pill pill-fail";
  return "pill";
}
