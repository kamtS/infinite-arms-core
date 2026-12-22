import type { Card, FactoryManifest, LabelSyncState } from "@infinite-arms/shared";
import type { FactoryStore, GithubGateway, GithubIssueRemote } from "../contracts.js";
import { FactoryHttpError } from "../http/errors.js";
import { GithubClient, GithubStatusError } from "./client.js";
import { applyLabels, type LabelClient } from "./labels.js";
import { cardMarker, publishedBody, syncProduct, toIssueLink } from "./sync.js";

interface RawIssue {
  number: number;
  title: string;
  body: string | null;
  html_url: string;
  state: "open" | "closed";
  labels: Array<string | { name: string }>;
  updated_at: string;
  pull_request?: unknown;
}
type RawLabel = { name: string };

interface GatewayOptions {
  mode?: GithubGateway["mode"];
  env?: NodeJS.ProcessEnv;
  recordLabelCreate?: (slug: string, name: string) => void;
}

function githubError(error: unknown): FactoryHttpError {
  if (error instanceof FactoryHttpError) return error;
  if (error instanceof GithubStatusError && (error.status === 401 || error.status === 403)) {
    return new FactoryHttpError(403, "github_forbidden", "GitHub rejected the credentials or repository permission.");
  }
  return new FactoryHttpError(503, "github_unavailable", "GitHub could not be reached. Your draft is safe; try again.");
}

function fromGithub(item: RawIssue): GithubIssueRemote {
  return {
    number: item.number, title: item.title, body: item.body ?? "", url: item.html_url,
    state: item.state, labels: item.labels.map((label) => typeof label === "string" ? label : label.name),
    updatedAt: item.updated_at
  };
}

// A repeat request shares the in-flight publish for this card.
class LiveGithubGateway implements GithubGateway {
  readonly mode = "live";
  private readonly publishing = new Map<string, ReturnType<GithubGateway["publishCard"]>>();
  private readonly creatingPr = new Map<string, Promise<{ prUrl: string | null; created: boolean }>>();

  private readonly client: GithubClient;

  constructor(private readonly store: FactoryStore, private readonly options: GatewayOptions) {
    this.client = new GithubClient(options.env ?? process.env);
  }

  private repoPath(manifest: FactoryManifest): string {
    const parts = manifest.product.repo.split("/");
    if (parts.length !== 2 || !parts[0] || !parts[1] || parts.some((part) => part === "." || part === "..")) {
      throw new FactoryHttpError(400, "invalid_manifest", "Use a GitHub owner and repository name.");
    }
    return `repos/${parts[0]}/${parts[1]}`;
  }

  private async listPages<T>(endpoint: string, state: "open" | "all", stop?: (entry: T) => boolean): Promise<T[]> {
    const items: T[] = [];
    for (let page = 1; ; page++) {
      const url = `${endpoint}?state=${state}&per_page=100${page === 1 ? "" : `&page=${page}`}`;
      const batch = await this.client.request<T[]>(url);
      const match = stop && batch.find(stop);
      if (match) return [match];
      if (!stop) items.push(...batch);
      if (batch.length < 100) return items;
    }
  }

  async listIssues(manifest: FactoryManifest): ReturnType<GithubGateway["listIssues"]> {
    try {
      const entries = await this.listPages<RawIssue>(`${this.repoPath(manifest)}/issues`, "open");
      return {
        issues: entries.filter((item) => !("pull_request" in item)).map(fromGithub),
        source: this.client.source
      };
    } catch (error) {
      throw githubError(error);
    }
  }

  syncProduct(manifest: FactoryManifest) {
    return syncProduct(this.store, this, manifest);
  }

  private labels(manifest: FactoryManifest): LabelClient {
    const repo = this.repoPath(manifest);
    return {
      exists: async (name) => {
        try {
          await this.client.request(`${repo}/labels/${encodeURIComponent(name)}`);
          return true;
        } catch (error) {
          if (error instanceof GithubStatusError && error.status === 404) return false;
          throw error;
        }
      },
      create: async (name) => {
        try {
          await this.client.request(`${repo}/labels`, "POST", { name, color: "1f4d3a" });
        } catch (error) {
          // A concurrent request may have created the same label.
          if (!(error instanceof GithubStatusError && error.status === 422 && await this.labels(manifest).exists(name))) {
            throw error;
          }
          return;
        }
        this.options.recordLabelCreate?.(manifest.product.slug, name);
      },
      add: async (number, labels) => {
        const result = await this.client.request<RawLabel[]>(`${repo}/issues/${number}/labels`, "POST", { labels });
        return result.map(({ name }) => name);
      }
    };
  }

  async syncCardLabels(manifest: FactoryManifest, card: Card): Promise<LabelSyncState> {
    if (manifest.github.labelPolicy === "read-only") return "read-only";
    try {
      const { state, labels } = await applyLabels(this.labels(manifest), manifest, card);
      if (card.issue && labels !== card.issue.labels) {
        const current = this.store.getCard(card.id);
        if (current?.issue?.number === card.issue.number) {
          this.store.updateCard(card.id, { issue: { ...current.issue, labels } });
        }
      }
      return state;
    } catch (error) {
      throw githubError(error);
    }
  }

  publishCard(manifest: FactoryManifest, card: Card): ReturnType<GithubGateway["publishCard"]> {
    const running = this.publishing.get(card.id);
    if (running) return running;
    const publish = this.publish(manifest, card).finally(() => this.publishing.delete(card.id));
    this.publishing.set(card.id, publish);
    return publish;
  }

  private async publish(manifest: FactoryManifest, card: Card): ReturnType<GithubGateway["publishCard"]> {
    try {
      let issue = card.issue;
      if (!issue) {
        const endpoint = `${this.repoPath(manifest)}/issues`;
        const marker = cardMarker(card.id);
        const [existing] = await this.listPages<RawIssue>(endpoint, "all", (item) =>
          !("pull_request" in item) && !!item.body?.startsWith(marker)
        );
        const item = existing ?? await this.client.request<RawIssue>(endpoint, "POST", { title: card.title, body: publishedBody(card) });
        issue = toIssueLink(fromGithub(item));
      }
      if (manifest.github.labelPolicy === "read-only") return { issue, labelSync: "read-only" };
      if (issue.state === "closed") return { issue, labelSync: card.labelSync };
      const result = await applyLabels(this.labels(manifest), manifest, { ...card, issue });
      return { issue: { ...issue, labels: result.labels }, labelSync: result.state };
    } catch (error) {
      throw githubError(error);
    }
  }

  async countOpenFactoryPrs(manifest: FactoryManifest): Promise<number> {
    try {
      const pulls = await this.listPages<{ head: { ref: string } }>(`${this.repoPath(manifest)}/pulls`, "open");
      return pulls.filter((item) => item.head.ref.startsWith("factory/")).length;
    } catch (error) {
      throw githubError(error);
    }
  }

  async commentOnIssue(manifest: FactoryManifest, issueNumber: number, body: string): Promise<void> {
    try {
      await this.client.request(`${this.repoPath(manifest)}/issues/${issueNumber}/comments`, "POST", { body });
    } catch (error) {
      throw githubError(error);
    }
  }

  createDraftPr(
    manifest: FactoryManifest,
    input: { branch: string; title: string; body: string }
  ): Promise<{ prUrl: string | null; created: boolean }> {
    const key = `${manifest.product.slug}:${input.branch}`;
    const inFlight = this.creatingPr.get(key);
    if (inFlight) return inFlight;
    const task = this.openDraftPr(manifest, input).finally(() => this.creatingPr.delete(key));
    this.creatingPr.set(key, task);
    return task;
  }

  private async openDraftPr(
    manifest: FactoryManifest,
    input: { branch: string; title: string; body: string }
  ): Promise<{ prUrl: string | null; created: boolean }> {
    try {
      const repo = this.repoPath(manifest);
      const owner = manifest.product.repo.split("/")[0]!;
      const headQuery = `${repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${input.branch}`)}&per_page=10`;
      const existing = await this.client.request<Array<{ html_url?: string }>>(headQuery);
      if (existing[0]?.html_url) return { prUrl: existing[0].html_url, created: false };
      try {
        const created = await this.client.request<{ html_url?: string }>(`${repo}/pulls`, "POST", {
          title: input.title,
          head: input.branch,
          base: manifest.product.defaultBranch,
          body: input.body,
          draft: true
        });
        return { prUrl: created.html_url ?? null, created: true };
      } catch (error) {
        if (error instanceof GithubStatusError && error.status === 422) {
          const retried = await this.client.request<Array<{ html_url?: string }>>(headQuery);
          if (retried[0]?.html_url) return { prUrl: retried[0].html_url, created: false };
          throw new FactoryHttpError(422, "github_validation", "GitHub rejected the draft pull request payload.");
        }
        throw error;
      }
    } catch (error) {
      throw githubError(error);
    }
  }
}

// Generic demo issues for the bundled examples (see examples/*.factory.config.json).
const demoSeeds: Record<string, Array<[string, string, string[]]>> = {
  "acme-storefront": [
    ["Keep the cart when returning from checkout", "Going back from the payment page should keep the items in the cart.", ["bug", "sf:status:inbox"]],
    ["Show the order total on the receipt email", "Put the item count and order total in the receipt summary.", ["enhancement", "sf:status:planned"]],
    ["Simplify the checkout form on mobile", "Make address entry easier on smaller screens.", ["enhancement", "sf:status:in_progress"]],
    ["Clarify the payment confirmation", "Show shoppers a clear confirmation after payment.", ["sf:status:in_review"]]
  ],
  "northstar-trello": [
    ["Fix the dashboard chart on small screens", "Keep the chart inside its panel on narrow windows.", ["team:kind:bug", "team:priority:high"]],
    ["Preview share cards before publishing", "Add a preview to the share settings page.", ["team:kind:idea", "team:status:planned"]],
    ["Make the activity list easier to scan", "Keep recent activity visible when filtering the list.", ["team:kind:idea", "team:status:in_progress"]],
    ["Clarify the team invite screen", "Explain what happens after sending an invite.", ["team:status:done"]]
  ]
};

export class DemoGithubGateway implements GithubGateway {
  readonly mode = "demo";
  private readonly repos = new Map<string, GithubIssueRemote[]>();

  constructor(private readonly store: FactoryStore) {}

  private repoIssues(manifest: FactoryManifest): GithubIssueRemote[] {
    const { repo, slug } = manifest.product;
    let issues = this.repos.get(repo);
    if (!issues) {
      issues = (demoSeeds[slug] ?? []).map(([title, body, labels], index) => ({
        number: index + 101, title, body, labels, state: "open",
        url: `https://github.com/${repo}/issues/${index + 101}`, updatedAt: new Date().toISOString()
      }));
      this.repos.set(repo, issues);
    }
    return issues;
  }

  async listIssues(manifest: FactoryManifest): ReturnType<GithubGateway["listIssues"]> {
    return { issues: structuredClone(this.repoIssues(manifest).filter((issue) => issue.state === "open")), source: "demo" };
  }

  syncProduct(manifest: FactoryManifest) {
    return syncProduct(this.store, this, manifest);
  }

  async publishCard(manifest: FactoryManifest, card: Card): ReturnType<GithubGateway["publishCard"]> {
    const labelSync = await this.syncCardLabels(manifest, card);
    if (card.issue) return { issue: card.issue, labelSync };
    const issues = this.repoIssues(manifest);
    const existing = issues.find((item) => item.body.startsWith(cardMarker(card.id)));
    if (existing) return { issue: toIssueLink(existing), labelSync };
    const savedNumbers = this.store.listCards(manifest.product.slug).map((item) => item.issue?.number ?? 0);
    const number = Math.max(100, ...issues.map((item) => item.number), ...savedNumbers) + 1;
    const published: GithubIssueRemote = {
      number, title: card.title, body: publishedBody(card), labels: [], state: "open",
      url: `https://github.com/${manifest.product.repo}/issues/${number}`, updatedAt: new Date().toISOString()
    };
    issues.push(published);
    return { issue: toIssueLink(published), labelSync };
  }

  async syncCardLabels(manifest: FactoryManifest, card: Card): Promise<LabelSyncState> {
    return manifest.github.labelPolicy === "read-only" ? "read-only" : card.labelSync;
  }

  async countOpenFactoryPrs(): Promise<number> {
    return 0;
  }

  async commentOnIssue(_manifest: FactoryManifest, _issueNumber: number, _body: string): Promise<void> {
    // Demo mode records grouped reports locally on the card body.
  }

  async createDraftPr(): Promise<{ prUrl: string | null; created: boolean }> {
    return { prUrl: null, created: false };
  }
}

export function createGithub(store: FactoryStore, options: GatewayOptions = {}): GithubGateway {
  const mode = options.mode ?? ((options.env ?? process.env).FACTORY_MODE === "demo" ? "demo" : "live");
  return mode === "demo" ? new DemoGithubGateway(store) : new LiveGithubGateway(store, options);
}
