import type { Card, FactoryManifest, LabelSyncState } from "@infinite-arms/shared";
import { FactoryHttpError } from "../http/errors.js";

export interface LabelClient {
  exists(name: string): Promise<boolean>;
  create(name: string): Promise<void>;
  add(issueNumber: number, names: string[]): Promise<string[]>;
}

export async function applyLabels(
  client: LabelClient, manifest: FactoryManifest, card: Card
): Promise<{ state: LabelSyncState; labels: string[] }> {
  const { labelPolicy, labelMap, managedPrefix } = manifest.github;
  if (labelPolicy === "read-only") {
    throw new FactoryHttpError(403, "label_policy", "This product's GitHub labels are read-only.");
  }
  if (!card.issue) return { state: "not-applicable", labels: [] };

  const names = new Set([labelMap.column[card.column], labelMap.kind[card.kind], labelMap.priority[card.priority]]);
  const available: string[] = [];
  let skipped = false;
  for (const name of names) {
    if (!name) continue;
    if (await client.exists(name)) {
      available.push(name);
    } else if (labelPolicy === "manage" && name.startsWith(`${managedPrefix}:`)) {
      await client.create(name);
      available.push(name);
    } else {
      skipped = true;
    }
  }
  const labels = available.length ? await client.add(card.issue.number, available) : card.issue.labels;
  return { state: skipped ? "skipped-missing" : "applied", labels };
}
