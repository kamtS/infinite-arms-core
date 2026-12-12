import { matchesGlob } from "node:path";
import type { Card, DigestPreviewResponse, FactoryManifest, Run } from "@infinite-arms/shared";
import type { DigestService, FactoryStore } from "../contracts.js";
import { FactoryHttpError } from "../http/errors.js";
import { redactTokens } from "../store/redact.js";
import { renderTemplate, type DigestSection } from "./template.js";
import { selectTransport, sendResend } from "./transport.js";

type Cadence = "daily" | "weekly";

function digestWindow(now: Date, timezone: string, cadence: Cadence) {
  const dateKey = new Intl.DateTimeFormat("sv-SE", { timeZone: timezone, dateStyle: "short" });
  const endKey = dateKey.format(now);
  const day = 86_400_000;
  const localMidnight = Date.parse(`${endKey}T00:00:00.000Z`) - (cadence === "weekly" ? 6 * day : 0);
  const startKey = new Date(localMidnight).toISOString().slice(0, 10);

  // Find the first instant of the local calendar date, including DST boundaries.
  let lower = localMidnight - 2 * day;
  let upper = localMidnight + 2 * day;
  while (upper - lower > 1) {
    const cut = Math.floor((lower + upper) / 2);
    if (dateKey.format(cut) < startKey) lower = cut;
    else upper = cut;
  }

  const display = new Intl.DateTimeFormat("en-AU", {
    timeZone: "UTC", day: "numeric", month: "short", year: "numeric"
  });
  const startLabel = display.format(localMidnight);
  const endLabel = display.format(Date.parse(`${endKey}T00:00:00.000Z`));
  return {
    since: new Date(upper).toISOString(), until: now.toISOString(), endLabel,
    windowLabel: cadence === "daily" ? startLabel : `${startLabel} to ${endLabel}`
  };
}

function clientText(manifest: FactoryManifest, env: NodeJS.ProcessEnv) {
  const secrets = Object.entries(env)
    .filter(([name, value]) => value && /(?:TOKEN|API_KEY|SECRET|PASSWORD|PRIVATE_KEY)/i.test(name))
    .flatMap(([name, value]) => [name, ...(value && value.length >= 6 ? [value] : [])])
    .sort((a, b) => b.length - a.length);

  return (value: string): string => {
    let text = redactTokens(value.replace(/[\r\n]+/g, " "));
    for (const secret of secrets) text = text.replaceAll(secret, "[redacted]");
    return text
      .replace(/\b(?:[A-Z0-9_]+(?:API_KEY|TOKEN|SECRET|PASSWORD|PRIVATE_KEY))\b/g, "[redacted]")
      .replace(/\S+/g, (word) => {
        const candidate = word.replace(/^[("'`\[]+|[)"'`\],:;]+$/g, "").replace(/^\.\//, "");
        const protectedPath = /(?:^|\/)\.env(?:\.|$)/.test(candidate) || manifest.rules.protected.some(({ glob }) =>
          matchesGlob(candidate, glob) || matchesGlob(candidate.replace(/\.$/, ""), glob)
        );
        return protectedPath ? "[redacted]" : word;
      })
      .replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 240);
  };
}

function pullRequestUrl(value: string | null | undefined, repo: string): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    const [, owner, name, kind, number] = url.pathname.split("/");
    if (url.origin === "https://github.com" && !url.username && !url.password &&
      `${owner}/${name}`.toLowerCase() === repo.toLowerCase() && kind === "pull" && /^\d+$/.test(number ?? "")) {
      return `https://github.com/${owner}/${name}/pull/${number}`;
    }
  } catch {
    return undefined;
  }
}

export function createDigest(
  store: FactoryStore, options: { host?: string; env?: NodeJS.ProcessEnv; mode?: "demo" | "live" } = {}
): DigestService {
  const env = options.env ?? process.env;
  const host = options.host ?? env.HOST ?? "127.0.0.1";
  const demo = (options.mode ?? env.FACTORY_MODE) === "demo";
  const transportEnv = demo ? { ...env, MAIL_TRANSPORT: "memory" } : env;

  function preview(manifest: FactoryManifest, cadence: Cadence, now = new Date()): DigestPreviewResponse {
    const window = digestWindow(now, manifest.digest.timezone, cadence);
    const { productSlug, productName, sections } = content(manifest, window);
    const subject = `${productName} ${cadence} · ${window.endLabel}`;
    const delivery = selectTransport(manifest, host, transportEnv);
    const transport = delivery.type === "off" || delivery.type === "resend" ? delivery.type : "local";
    return {
      productSlug, productName, cadence, windowLabel: window.windowLabel, subject,
      ...renderTemplate(subject, window.windowLabel, sections), transport,
      transportNote: transport === "resend" ? "Will send with Resend."
        : transport === "local" ? "Will stay on this Mac." : "Email is not configured."
    };
  }

  function content(manifest: FactoryManifest, { since, until }: { since: string; until: string }) {
    const productSlug = manifest.product.slug;
    const plain = clientText(manifest, env);
    const cards = store.listCards(productSlug);
    const activity = store.listActivity(productSlug, since).filter((entry) => entry.createdAt <= until);
    const inWindow = (value: string | null | undefined) => !!value && value >= since && value <= until;
    const statusLabel: Record<Run["status"], string> = {
      queued: "Queued", planning: "Planning", planned: "Plan ready", building: "Building",
      verifying: "Verifying", reviewing: "Reviewing", pr_ready: "Review complete", failed: "Failed", blocked: "Blocked"
    };

    const describe = (entries: Card[]) => entries.map((card) => {
      const run = store.listRunsForCard(card.id, -1)
        .filter((entry) => inWindow(entry.finishedAt))
        .sort((a, b) => b.finishedAt!.localeCompare(a.finishedAt!))[0];
      const url = pullRequestUrl(card.prUrl, manifest.product.repo) ?? pullRequestUrl(run?.prUrl, manifest.product.repo);
      const parts = [
        plain(card.title),
        card.planApproval === "pending" ? "Plan waiting for your sign-off" : null,
        run ? statusLabel[run.status] : null,
        run?.verdict ?? null,
        run?.status === "pr_ready" && !url ? "no PR" : null
      ];
      return { text: parts.filter(Boolean).join(" · "), url };
    });

    const recentlyShipped = new Set(activity.filter((entry) => entry.kind === "column_change" && entry.toColumn === "done")
      .map((entry) => entry.cardId));
    const now = cards.filter((card) => card.column !== "done" &&
      (card.column === "in_review" || card.planApproval === "pending"));
    const nowIds = new Set(now.map(({ id }) => id));

    // Cap before loading run history for backlog cards that will not be shown.
    const backlog = cards.filter((card) =>
      (card.column === "intake" || card.column === "ready") && !nowIds.has(card.id));
    const later = describe(backlog.slice(0, 10));
    if (backlog.length > later.length) later.push({ text: `…and ${backlog.length - later.length} more on the board`, url: undefined });

    const sections: DigestSection[] = [
      { heading: "Now", note: "Waiting on your approval or in review.", items: describe(now) },
      { heading: "Building", note: "Agents are working on these.",
        items: describe(cards.filter((card) => card.column === "building" && !nowIds.has(card.id))) },
      { heading: "Shipped", note: "Finished in this window.", items: describe(cards.filter((card) => card.column === "done" &&
        (recentlyShipped.has(card.id) || inWindow(card.updatedAt)))) },
      { heading: "Later", note: "Intake and backlog.", items: later }
    ];
    return { productSlug, productName: plain(manifest.product.name), sections };
  }

  return {
    preview,
    async send(manifest, cadence, now) {
      const message = preview(manifest, cadence, now);
      const delivery = selectTransport(manifest, host, transportEnv);
      const outbox = { productSlug: manifest.product.slug, cadence, markdown: message.markdown };
      if (delivery.type === "off") {
        store.recordOutbox({ ...outbox, status: "not_configured", detail: delivery.detail });
        throw new FactoryHttpError(409, "mail_not_configured", delivery.detail);
      }
      if (delivery.type === "memory" || delivery.type === "log") {
        const detail = `local ${delivery.type} transport`;
        store.recordOutbox({ ...outbox, status: "sent", detail });
        if (delivery.type === "log") console.info(`[digest] ${message.subject}`);
        return { status: "sent", detail, localCapture: true };
      }
      let detail: string;
      try {
        detail = await sendResend(delivery, message);
      } catch {
        detail = "Resend could not send the digest.";
        store.recordOutbox({ ...outbox, status: "failed", detail });
        return { status: "failed", detail, localCapture: false };
      }
      store.recordOutbox({ ...outbox, status: "sent", detail });
      return { status: "sent", detail, localCapture: false };
    }
  };
}
