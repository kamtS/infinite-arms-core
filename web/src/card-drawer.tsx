import { useEffect, useRef, useState } from "react";
import { CARD_KINDS, COLUMN_IDS, PRIORITIES } from "@infinite-arms/shared";
import type {
  ArtifactName,
  Card,
  CardKind,
  ColumnId,
  Priority,
  ProviderHealth,
  ProviderId,
  RouteConfig,
  RouteRole,
  Run,
  RunArtifacts
} from "@infinite-arms/shared";
import { api, errorMessage } from "./api";
import {
  columnLabel,
  fallbackProviderLabel,
  isActiveRun,
  kindLabel,
  priorityLabel,
  roleLabel,
  runStatusLabel,
  sameUnderlyingVendor,
  verdictLabel
} from "./copy";
import { Banner, Dialog } from "./dialog";
import { summarizeCardBody } from "./summary";
import { Terminal } from "./terminal";

const ARTIFACTS: Array<{ name: ArtifactName; label: string }> = [
  { name: "plan", label: "Plan" },
  { name: "pr_preview", label: "PR Preview" },
  { name: "diff", label: "Diff" },
  { name: "verification", label: "Verification" },
  { name: "verdict", label: "Critic" }
];

const ROLES: readonly RouteRole[] = ["planner", "builder", "reviewer"];

export function CardDrawer({
  cardId,
  snapshot,
  clientView,
  demo,
  checkoutExists,
  requirePlanApproval,
  providers,
  onClose,
  onCard
}: {
  cardId: string;
  snapshot: Card | null;
  clientView: boolean;
  demo: boolean;
  checkoutExists: boolean;
  requirePlanApproval: boolean;
  providers: ProviderHealth[];
  onClose: () => void;
  onCard: (card: Card) => void;
}) {
  const [card, setCard] = useState<Card | null>(snapshot);
  const [runs, setRuns] = useState<Run[]>([]);
  const [artifacts, setArtifacts] = useState<RunArtifacts | null>(null);
  const [title, setTitle] = useState(snapshot?.title ?? "");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [dryRun, setDryRun] = useState(true);
  const [tab, setTab] = useState<ArtifactName | null>(null);
  const [texts, setTexts] = useState<Partial<Record<ArtifactName, string>>>({});
  const [artifactError, setArtifactError] = useState<string | null>(null);
  const onCardRef = useRef(onCard);
  onCardRef.current = onCard;

  async function refresh() {
    const detail = await api.card(cardId);
    const ordered = [...detail.runs].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    setCard(detail.card);
    setTitle(detail.card.title);
    setRuns(ordered);
    onCardRef.current(detail.card);
    const latest = ordered.find((run) => isActiveRun(run.status)) ?? ordered[0] ?? null;
    if (!latest) {
      setArtifacts(null);
      return detail.card;
    }
    try {
      const runDetail = await api.run(latest.id);
      setArtifacts(runDetail.artifacts);
    } catch {
      setArtifacts(null);
    }
    return detail.card;
  }

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    void refresh()
      .catch((err: unknown) => {
        if (!cancelled) setError(errorMessage(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // Refresh when the opened card changes. Snapshot updates are applied below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cardId]);

  useEffect(() => {
    if (!snapshot || !card) return;
    if (snapshot.id !== card.id) return;
    if (snapshot.updatedAt === card.updatedAt) return;
    setCard(snapshot);
    setTitle(snapshot.title);
  }, [snapshot, card]);

  const active = runs.find((run) => isActiveRun(run.status)) ?? null;
  const latest = active ?? runs[0] ?? null;
  const defaultTab: ArtifactName | null = latest
    ? latest.status === "planned" || latest.status === "planning" || latest.status === "queued"
      ? "plan"
      : artifacts?.pr_preview
        ? "pr_preview"
        : artifacts?.plan
          ? "plan"
          : null
    : null;
  const activeTab = tab ?? defaultTab;

  useEffect(() => {
    if (!latest || !activeTab) return;
    if (!artifacts) return;
    if (artifacts[activeTab] === false) {
      setArtifactError(null);
      return;
    }
    if (texts[activeTab] !== undefined) return;
    let cancelled = false;
    setArtifactError(null);
    void api.artifact(latest.id, activeTab).then(
      (text) => {
        if (!cancelled) setTexts((current) => ({ ...current, [activeTab]: text }));
      },
      (err: unknown) => {
        if (!cancelled) setArtifactError(errorMessage(err));
      }
    );
    return () => {
      cancelled = true;
    };
  }, [latest, activeTab, artifacts, texts]);

  async function patch(body: Parameters<typeof api.updateCard>[1]) {
    if (!card) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await api.updateCard(card.id, body);
      setCard(updated);
      setTitle(updated.title);
      onCardRef.current(updated);
    } catch (err) {
      setError(errorMessage(err));
      throw err;
    } finally {
      setBusy(false);
    }
  }

  async function run(action: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await action();
      setTexts({});
      setTab(null);
      await refresh();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const runBlock = card ? runBlockedReason(card, { active: Boolean(active), checkoutExists, requirePlanApproval }) : null;
  const planBlock = !checkoutExists ? "The checkout folder is missing." : active ? "A run is already going." : null;
  const waitingOnPlan = Boolean(card && requirePlanApproval && card.planApproval === "none");
  const planWaitHint = waitingOnPlan
    ? "Approve plan waits until a Plan Card is generated. Generate a plan first."
    : null;
  const visibleArtifacts = ARTIFACTS.filter((item) => !(clientView && item.name === "verification"));

  return (
    <Dialog
      className="drawer wide"
      title={title || "Card"}
      hideTitle={Boolean(card)}
      busy={busy}
      heading={
        card ? (
          <input
            className="title-input"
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
        ) : null
      }
      onClose={onClose}
    >
      {loading && !card ? <p className="hint">Loading the card…</p> : null}
      <Banner message={error ?? card?.latestError ?? null} />
      {card ? (
        <div className="stack">
          {clientView ? <p className="summary-block">{summarizeCardBody(card.body) || "No summary yet."}</p> : null}
          <div className="split">
            <label className="field">
              Column
              <select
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
              <select value={card.kind} onChange={(event) => void patch({ kind: event.target.value as CardKind })}>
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
                disabled={busy || demo}
              >
                Open GitHub issue
              </button>
              {demo ? <p className="hint">Demo mode keeps this on this Mac.</p> : null}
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
                  onClick={() => void run(() => api.startRun(card.id, { mode: "plan", dryRun: true, publishPr: false }))}
                  disabled={busy || Boolean(planBlock)}
                >
                  Generate plan
                </button>
                {card.planApproval === "pending" || waitingOnPlan ? (
                  <button
                    type="button"
                    onClick={() => void patch({ planApproval: "approved" })}
                    disabled={busy || card.planApproval !== "pending"}
                  >
                    Approve plan
                  </button>
                ) : null}
                <button
                  type="button"
                  className="primary"
                  onClick={() =>
                    void run(() =>
                      api.startRun(card.id, {
                        mode: card.planApproval === "approved" ? "build" : "full",
                        dryRun,
                        publishPr: !dryRun
                      })
                    )
                  }
                  disabled={busy || Boolean(runBlock)}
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
                <input type="checkbox" checked={dryRun} onChange={(event) => setDryRun(event.target.checked)} />
                Dry run (PR preview only)
              </label>
              {planWaitHint ? <p className="hint">{planWaitHint}</p> : null}
              {planBlock && !runBlock ? <p className="hint">{planBlock}</p> : null}
              {runBlock && runBlock !== planWaitHint ? <p className="hint">{runBlock}</p> : null}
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
            </section>
          )}

          {clientView || !active ? null : (
            <section className="stack">
              <h3>Live terminal</h3>
              <Terminal
                runId={active.id}
                onDone={() => {
                  void refresh().catch((err: unknown) => setError(errorMessage(err)));
                }}
              />
            </section>
          )}

          {clientView || !latest ? null : (
            <section className="stack">
              <h3>Artifacts</h3>
              <div className="segmented" role="group" aria-label="Artifacts">
                {visibleArtifacts.map((item) => (
                  <button
                    key={item.name}
                    type="button"
                    aria-pressed={activeTab === item.name}
                    onClick={() => setTab(item.name)}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
              <Banner message={artifactError} />
              {activeTab && texts[activeTab] !== undefined ? (
                <pre className={activeTab === "diff" ? "artifact clip" : "artifact"}>{texts[activeTab]}</pre>
              ) : activeTab && artifacts && artifacts[activeTab] === false ? (
                <p className="hint">Not written yet.</p>
              ) : activeTab ? (
                <p className="hint">Loading…</p>
              ) : (
                <p className="hint">Choose an artifact.</p>
              )}
            </section>
          )}

          {latest && (latest.mode !== "plan" || latest.verdict || card.latestVerdict) ? (
            <section className="stack tight">
              <h3>{clientView ? "Review" : "Critic"}</h3>
              <span className={verdictClass(latest.verdict ?? card.latestVerdict)}>
                {verdictLabel(latest.verdict ?? card.latestVerdict, clientView)}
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
                <p>Demo run, no pull request.</p>
              ) : (
                <p className="hint">No pull request yet.</p>
              )}
            </section>
          ) : null}

          {clientView ? null : (
            <RouteEditor
              route={card.route}
              providers={providers}
              disabled={busy || Boolean(active)}
              disabledReason={active ? "A run is already going." : null}
              onSave={async (route) => {
                await patch({ route });
              }}
            />
          )}

          {clientView || active || !latest ? null : (
            <section className="stack">
              <h3>Run log</h3>
              <Terminal runId={latest.id} />
            </section>
          )}

          {clientView ? null : card.paths.length > 0 ? (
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
          ) : (
            <pre className="notes">{card.body}</pre>
          )}
        </div>
      ) : null}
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
  onSave: (route: RouteConfig) => Promise<void>;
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
    await onSave(next);
    setOpen(false);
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
          {ROLES.map((role) => (
            <div className="split" key={role}>
              <label className="field">
                {roleLabel(role)}
                <select
                  value={draft[role].provider}
                  onChange={(event) =>
                    setDraft((current) => ({
                      ...current,
                      [role]: { ...current[role], provider: event.target.value as ProviderId }
                    }))
                  }
                >
                  {optionsFor(providers, draft[role].provider, role === "builder").map((provider) => (
                    <option key={provider.id} value={provider.id}>
                      {provider.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                Optional override
                <input
                  value={draft[role].model ?? ""}
                  placeholder="Default"
                  aria-label={`${roleLabel(role)} override`}
                  onChange={(event) =>
                    setDraft((current) => ({
                      ...current,
                      [role]: { ...current[role], model: event.target.value }
                    }))
                  }
                />
              </label>
            </div>
          ))}
          <Banner message={localError} />
          <button type="button" onClick={() => void save()} disabled={disabled}>
            Save route
          </button>
        </div>
      ) : null}
    </section>
  );
}

function optionsFor(providers: ProviderHealth[], current: ProviderId, requireWrite: boolean): ProviderHealth[] {
  const ready = providers.filter((provider) => provider.state === "ready" && (!requireWrite || provider.supportsWrite));
  if (ready.some((provider) => provider.id === current)) return ready;
  const existing = providers.find((provider) => provider.id === current);
  return existing ? [...ready, existing] : ready;
}

function normalizeRoute(route: RouteConfig): RouteConfig {
  const clean = (model: string | null) => {
    const trimmed = model?.trim() ?? "";
    return trimmed.length > 0 ? trimmed : null;
  };
  return {
    planner: { provider: route.planner.provider, model: clean(route.planner.model) },
    builder: { provider: route.builder.provider, model: clean(route.builder.model) },
    reviewer: { provider: route.reviewer.provider, model: clean(route.reviewer.model) }
  };
}

function runBlockedReason(
  card: Card,
  opts: { active: boolean; checkoutExists: boolean; requirePlanApproval: boolean }
): string | null {
  if (opts.active) return "A run is already going.";
  if (!opts.checkoutExists) return "The checkout folder is missing.";
  if (opts.requirePlanApproval && card.planApproval === "none") {
    return "Approve plan waits until a Plan Card is generated. Generate a plan first.";
  }
  if (opts.requirePlanApproval && card.planApproval !== "approved") return "Approve the plan before you start a run.";
  return null;
}

function verdictClass(verdict: "PASS" | "FAIL" | null): string {
  if (verdict === "PASS") return "pill pill-pass";
  if (verdict === "FAIL") return "pill pill-fail";
  return "pill";
}
