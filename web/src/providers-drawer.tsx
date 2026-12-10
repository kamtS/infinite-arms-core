import { useEffect, useState } from "react";
import type { ProviderHealth, ProviderId, RouteConfig, RouteRole } from "@infinite-arms/shared";
import { errorMessage } from "./api";
import { authModeLabel, roleLabel, sameUnderlyingVendor } from "./copy";
import { Banner, Dialog } from "./dialog";

const LOCAL_ORDER: readonly ProviderId[] = ["claude", "codex", "tfcode", "cursor", "antigravity"];
const API_ORDER: readonly ProviderId[] = ["anthropic", "openai", "toothfairy", "openrouter"];
const ROLES: readonly RouteRole[] = ["planner", "builder", "reviewer"];

export function ProvidersDrawer({
  productName,
  defaultRoute,
  providers,
  error,
  busy,
  onClose,
  onRefresh,
  onSaveRoute
}: {
  productName: string | null;
  defaultRoute: RouteConfig | null;
  providers: ProviderHealth[];
  error: string | null;
  busy: boolean;
  onClose: () => void;
  onRefresh: () => void;
  onSaveRoute?: (route: RouteConfig, applyToIdleCards: boolean) => Promise<void>;
}) {
  const grouped = groupProviders(providers);
  const [draft, setDraft] = useState<RouteConfig | null>(defaultRoute);
  const [applyToIdleCards, setApplyToIdleCards] = useState(true);
  const [saving, setSaving] = useState(false);
  const [routeError, setRouteError] = useState<string | null>(null);

  useEffect(() => {
    setDraft(defaultRoute);
    setRouteError(null);
  }, [defaultRoute, productName]);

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

  return (
    <Dialog className="drawer" title="Runtimes & default route" busy={busy || saving} onClose={onClose}>
      <div className="stack">
        {productName && draft && onSaveRoute ? (
          <section className="group">
            <h3>Default route — {productName}</h3>
            <p className="hint">
              Choose who plans, builds, and critiques cards for this product. Cards can still override this individually.
            </p>
            <div className="stack">
              {ROLES.map((role) => (
                <div className="split" key={role}>
                  <label className="field">
                    {roleLabel(role)}
                    <select
                      value={draft[role].provider}
                      disabled={saving}
                      onChange={(event) =>
                        setDraft((current) =>
                          current
                            ? {
                                ...current,
                                [role]: { ...current[role], provider: event.target.value as ProviderId }
                              }
                            : current
                        )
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
                    Model override
                    <input
                      value={draft[role].model ?? ""}
                      placeholder="Default"
                      aria-label={`${roleLabel(role)} model override`}
                      disabled={saving}
                      onChange={(event) =>
                        setDraft((current) =>
                          current
                            ? {
                                ...current,
                                [role]: { ...current[role], model: event.target.value }
                              }
                            : current
                        )
                      }
                    />
                  </label>
                </div>
              ))}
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
          <button type="button" onClick={onRefresh} disabled={busy}>
            {busy ? "Checking…" : "Check again"}
          </button>
        </div>
        <Banner message={error} />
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
  const known = new Set<ProviderId>([...LOCAL_ORDER, ...API_ORDER, "demo"]);
  return {
    local: take(LOCAL_ORDER),
    api: take(API_ORDER),
    demo: byId.get("demo") ?? null,
    other: providers.filter((provider) => !known.has(provider.id))
  };
}
