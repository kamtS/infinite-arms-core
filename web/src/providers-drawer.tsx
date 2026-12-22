import { useEffect, useRef, useState } from "react";
import {
  API_PROVIDER_IDS,
  CLI_PROVIDER_IDS,
  type ProviderHealth,
  type ProviderId,
  type RouteConfig,
  type WorkerSummary
} from "@infinite-arms/shared";
import { errorMessage } from "./api";
import { authModeLabel, sameUnderlyingVendor, workerDetailSummary, workerStatusLabel } from "./copy";
import { Banner, Dialog } from "./dialog";
import { RouteFields, normalizeRoute } from "./route-fields";

export function ProvidersDrawer({
  productName,
  defaultRoute,
  providers,
  workersEnabled = false,
  workers = [],
  workersError = null,
  error,
  busy,
  onClose,
  onRefresh,
  onSaveRoute,
  onRevokeWorker
}: {
  productName: string | null;
  defaultRoute: RouteConfig | null;
  providers: ProviderHealth[];
  workersEnabled?: boolean;
  workers?: WorkerSummary[];
  workersError?: string | null;
  error: string | null;
  busy: boolean;
  onClose: () => void;
  onRefresh: () => void;
  onSaveRoute?: (route: RouteConfig, applyToIdleCards: boolean) => Promise<void>;
  onRevokeWorker?: (workerId: string) => Promise<void>;
}) {
  const grouped = groupProviders(providers);
  const [draft, setDraft] = useState<RouteConfig | null>(defaultRoute);
  const [applyToIdleCards, setApplyToIdleCards] = useState(true);
  const [saving, setSaving] = useState(false);
  const [routeError, setRouteError] = useState<string | null>(null);
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [revokeError, setRevokeError] = useState<string | null>(null);
  const confirmButtonRef = useRef<HTMLButtonElement | null>(null);
  const revokeButtonRefs = useRef(new Map<string, HTMLButtonElement | null>());
  const returnFocusWorkerId = useRef<string | null>(null);

  useEffect(() => {
    setDraft(defaultRoute);
    setRouteError(null);
  }, [defaultRoute, productName]);

  useEffect(() => {
    if (confirmRevokeId && !workers.some((w) => w.id === confirmRevokeId && w.status !== "revoked")) {
      setConfirmRevokeId(null);
    }
  }, [confirmRevokeId, workers]);

  useEffect(() => {
    if (confirmRevokeId) {
      confirmButtonRef.current?.focus();
    } else if (returnFocusWorkerId.current) {
      const targetId = returnFocusWorkerId.current;
      returnFocusWorkerId.current = null;
      revokeButtonRefs.current.get(targetId)?.focus();
    }
  }, [confirmRevokeId]);

  async function saveRoute() {
    if (!draft || !onSaveRoute) return;
    const next = normalizeRoute(draft);
    if (sameUnderlyingVendor(next)) {
      setRouteError("The critic has to be a different vendor from the builder.");
      return;
    }
    setSaving(true);
    setRouteError(null);
    try {
      await onSaveRoute(next, applyToIdleCards);
    } catch (err) {
      setRouteError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  async function revokeWorker(workerId: string) {
    if (!onRevokeWorker) return;
    setRevokingId(workerId);
    setRevokeError(null);
    try {
      await onRevokeWorker(workerId);
      setConfirmRevokeId(null);
    } catch (err) {
      setRevokeError(errorMessage(err));
    } finally {
      setRevokingId(null);
    }
  }

  return (
    <Dialog className="drawer" title="Runtimes & default route" busy={busy || saving || Boolean(revokingId)} onClose={onClose}>
      <div className="stack">
        {productName && draft && onSaveRoute ? (
          <section className="group">
            <h3>Default route — {productName}</h3>
            <p className="hint">
              Choose who plans, builds, and critiques cards for this product. Cards can still override this individually.
            </p>
            <div className="stack">
              <RouteFields route={draft} providers={providers} disabled={saving} onChange={setDraft} />
              <label className="check">
                <input
                  type="checkbox"
                  checked={applyToIdleCards}
                  disabled={saving}
                  onChange={(event) => setApplyToIdleCards(event.target.checked)}
                />
                Apply to existing open cards (skips active runs)
              </label>
              <Banner message={routeError} />
              <div className="actions-row">
                <button type="button" className="primary" onClick={() => void saveRoute()} disabled={saving}>
                  {saving ? "Saving…" : "Save default route"}
                </button>
              </div>
            </div>
          </section>
        ) : null}

        <div className="row-between">
          <p className="hint">Presence only. No balances, no secret fields.</p>
          <button
            type="button"
            onClick={() => {
              setRevokeError(null);
              setConfirmRevokeId(null);
              onRefresh();
            }}
            disabled={busy || revokingId !== null}
          >
            {busy ? "Checking…" : "Check again"}
          </button>
        </div>
        <Banner message={error} />
        {workersEnabled ? (
          <section className="group">
            <h3>Remote workers</h3>
            <Banner message={revokeError ?? workersError} />
            {workers.length === 0 ? (
              <p className="empty">No remote workers enrolled yet.</p>
            ) : (
              workers.map((worker) => (
                <div key={worker.id} className="runtime worker-row">
                  <span className={worker.status === "online" ? "dot ready" : "dot"} aria-hidden="true" />
                  <span className="runtime-name worker-name" title={worker.name}>{worker.name}</span>
                  <span className="badge">{workerStatusLabel(worker.status)}</span>
                  {worker.status !== "revoked" && onRevokeWorker ? (
                    <span className="worker-actions">
                      {confirmRevokeId === worker.id ? (
                        <>
                          <button
                            ref={confirmButtonRef}
                            type="button"
                            aria-label={`Confirm revoke ${worker.name}`}
                            disabled={revokingId !== null}
                            onClick={() => void revokeWorker(worker.id)}
                          >
                            {revokingId === worker.id ? "Revoking…" : "Confirm revoke"}
                          </button>
                          <button
                            type="button"
                            className="ghost"
                            aria-label={`Cancel revoking ${worker.name}`}
                            disabled={revokingId !== null}
                            onClick={() => {
                              returnFocusWorkerId.current = worker.id;
                              setConfirmRevokeId(null);
                            }}
                          >
                            Cancel
                          </button>
                        </>
                      ) : (
                        <button
                          ref={(node) => {
                            if (node) revokeButtonRefs.current.set(worker.id, node);
                            else revokeButtonRefs.current.delete(worker.id);
                          }}
                          type="button"
                          className="ghost"
                          aria-label={`Revoke ${worker.name}`}
                          disabled={revokingId !== null}
                          onClick={() => {
                            setRevokeError(null);
                            setConfirmRevokeId(worker.id);
                          }}
                        >
                          Revoke
                        </button>
                      )}
                    </span>
                  ) : null}
                  <span className="runtime-detail worker-detail">{workerDetailSummary(worker)}</span>
                </div>
              ))
            )}
            <p className="hint">
              Workers authenticate with hashed tokens from POST /api/workers/enrolments. Tokens are never shown here.
            </p>
          </section>
        ) : null}
        <ProviderGroup title="Local subscriptions on this Mac" rows={grouped.local} empty="Nothing reported for this Mac." />
        <ProviderGroup title="API keys & ToothFairyAI" rows={grouped.api} empty="No key slots reported." />
        <section className="group">
          <h3>Demo runner</h3>
          {grouped.demo ? (
            <ProviderRow provider={grouped.demo} />
          ) : (
            <p className="empty">Demo runner was not reported.</p>
          )}
          <p className="hint">Simulated runner. No repo edits.</p>
        </section>
        {grouped.other.length > 0 ? <ProviderGroup title="Other" rows={grouped.other} empty="" /> : null}
        <p className="hint">Keys are read from the environment. This screen never stores them.</p>
      </div>
    </Dialog>
  );
}

function ProviderGroup({ title, rows, empty }: { title: string; rows: ProviderHealth[]; empty: string }) {
  return (
    <section className="group">
      <h3>{title}</h3>
      {rows.length === 0 ? <p className="empty">{empty}</p> : rows.map((provider) => <ProviderRow key={provider.id} provider={provider} />)}
    </section>
  );
}

function ProviderRow({ provider }: { provider: ProviderHealth }) {
  return (
    <div className="runtime">
      <span className={provider.state === "ready" ? "dot ready" : "dot"} aria-hidden="true" />
      <span className="runtime-name">{provider.label}</span>
      <span className="badge">{authModeLabel(provider.authMode)}</span>
      <span className="runtime-detail">{provider.detail}</span>
    </div>
  );
}

function groupProviders(providers: ProviderHealth[]): {
  local: ProviderHealth[];
  api: ProviderHealth[];
  demo: ProviderHealth | null;
  other: ProviderHealth[];
} {
  const byId = new Map(providers.map((provider) => [provider.id, provider]));
  const take = (ids: readonly ProviderId[]) =>
    ids.flatMap((id) => {
      const found = byId.get(id);
      return found ? [found] : [];
    });
  const known = new Set<ProviderId>([...CLI_PROVIDER_IDS, ...API_PROVIDER_IDS, "demo"]);
  return {
    local: take(CLI_PROVIDER_IDS),
    api: take(API_PROVIDER_IDS),
    demo: byId.get("demo") ?? null,
    other: providers.filter((provider) => !known.has(provider.id))
  };
}
