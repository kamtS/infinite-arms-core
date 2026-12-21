import { isLiveRunner, parseManifest, FactoryConfigError, type FactoryManifest } from "@infinite-arms/shared";
import type { ProviderRegistry } from "../contracts.js";
import { FactoryHttpError } from "./errors.js";

export function invalidBody(message = "Send a valid request body."): never {
  throw new FactoryHttpError(400, "invalid_body", message);
}

export function bodyFields(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== "object" || !value || Array.isArray(value)) invalidBody();
  if (Object.keys(value).some((key) => !keys.includes(key))) invalidBody("The request contains an unknown field.");
  return value as Record<string, unknown>;
}

export function text(value: unknown, name: string, allowEmpty = false): string {
  if (typeof value !== "string" || (!allowEmpty && !value.trim())) invalidBody(`Enter a valid ${name}.`);
  return value;
}

export function shaText(value: unknown, name: string): string {
  const valueStr = text(value, name);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(valueStr)) invalidBody(`Enter a valid ${name}.`);
  return valueStr;
}

export function oneOf<T extends string>(value: unknown, choices: readonly T[], name: string): T {
  if (typeof value !== "string" || !choices.includes(value as T)) invalidBody(`Choose a valid ${name}.`);
  return value as T;
}

export function strings(value: unknown, name: string): string[] {
  if (!Array.isArray(value)) invalidBody(`Enter a list of ${name}.`);
  return value.map((item) => text(item, name));
}

export function validateManifest(manifest: unknown, allowDemoRoute: boolean): FactoryManifest {
  try {
    return parseManifest(manifest, { allowDemoRoute });
  } catch (error) {
    if (error instanceof FactoryConfigError) invalidBody(error.message);
    throw error;
  }
}

/** The product default and per-card overrides have the same builder requirements. */
export function validateRoute(
  manifest: FactoryManifest, route: unknown, allowDemoRoute: boolean, providers: ProviderRegistry
): FactoryManifest {
  const updated = validateManifest({ ...manifest, route }, allowDemoRoute);
  if (!allowDemoRoute) {
    for (const [role, slot] of Object.entries(updated.route)) {
      if (!isLiveRunner(slot.provider)) invalidBody(`Choose a runnable CLI for ${role}. ${slot.provider} supports detection only.`);
    }
    const builder = providers.getHealth(updated.route.builder.provider);
    if (!builder.supportsWrite) {
      throw new FactoryHttpError(400, "invalid_route", `${builder.label} cannot edit code, so it cannot be the builder.`);
    }
  }
  return updated;
}
