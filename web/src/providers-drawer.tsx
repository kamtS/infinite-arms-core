import type { ProviderHealth, ProviderId } from "@infinite-arms/shared";
import { authModeLabel } from "./copy";
import { Banner, Dialog } from "./dialog";

const LOCAL_ORDER: readonly ProviderId[] = ["claude", "codex", "tfcode", "cursor", "antigravity"];
const API_ORDER: readonly ProviderId[] = ["anthropic", "openai", "toothfairy", "openrouter"];

export function ProvidersDrawer({
  providers,
  error,
  busy,
  onClose,
  onRefresh
}: {
  providers: ProviderHealth[];
  error: string | null;
  busy: boolean;
  onClose: () => void;
  onRefresh: () => void;
}) {
  const grouped = groupProviders(providers);
  return (
    <Dialog className="drawer" title="Runtimes" busy={busy} onClose={onClose}>
      <div className="stack">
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
