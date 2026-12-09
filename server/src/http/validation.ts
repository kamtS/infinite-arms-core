import { parseManifest, FactoryConfigError, type FactoryManifest } from "@infinite-arms/shared";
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
