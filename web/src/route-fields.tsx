import { isLiveRunner, type ProviderHealth, type ProviderId, type RouteConfig, type RouteRole } from "@infinite-arms/shared";
import { fallbackProviderLabel, roleLabel } from "./copy";

export const ROLES: readonly RouteRole[] = ["planner", "builder", "reviewer"];

export function normalizeRoute(route: RouteConfig): RouteConfig {
  const clean = (role: RouteRole) => ({ ...route[role], model: route[role].model?.trim() || null });
  return { planner: clean("planner"), builder: clean("builder"), reviewer: clean("reviewer") };
}

export function RouteFields({ route, providers, disabled, onChange }: {
  route: RouteConfig;
  providers: ProviderHealth[];
  disabled: boolean;
  onChange: (route: RouteConfig) => void;
}) {
  return (
    <>
      {ROLES.map((role) => {
        const slot = route[role];
        const choices = providers.filter((item) => item.id === slot.provider ||
          (isLiveRunner(item.id) && item.state === "ready" && (role !== "builder" || item.supportsWrite)));
        return (
          <div className="split" key={role}>
            <label className="field">
              {roleLabel(role)}
              <select
                value={slot.provider}
                disabled={disabled}
                onChange={(event) => onChange({
                  ...route, [role]: { ...slot, provider: event.target.value as ProviderId }
                })}
              >
                {!choices.some((item) => item.id === slot.provider) ? (
                  <option value={slot.provider}>{fallbackProviderLabel(slot.provider)}</option>
                ) : null}
                {choices.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
              </select>
            </label>
            <label className="field">
              Model override
              <input
                value={slot.model ?? ""}
                placeholder="Default"
                aria-label={`${roleLabel(role)} model override`}
                disabled={disabled}
                onChange={(event) => onChange({ ...route, [role]: { ...slot, model: event.target.value } })}
              />
            </label>
          </div>
        );
      })}
    </>
  );
}
