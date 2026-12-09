import { execFileSync } from "node:child_process";
import type { Card, FactoryManifest, LabelSyncState } from "@infinite-arms/shared";
import type { FactoryStore, GithubGateway, GithubIssueRemote } from "../contracts.js";
import { FactoryHttpError } from "../http/errors.js";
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
type GitHubMethod = "GET" | "POST";

interface GatewayOptions {
  mode?: GithubGateway["mode"];
  env?: NodeJS.ProcessEnv;
  recordLabelCreate?: (slug: string, name: string) => void;
}

class GithubStatusError extends Error {
  constructor(readonly status: number) { super(`GitHub returned ${status}`); }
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

  constructor(private readonly store: FactoryStore, private readonly options: GatewayOptions) {}

  private token(): string | undefined {
    const env = this.options.env ?? process.env;
    return env.GH_TOKEN?.trim() || env.GITHUB_TOKEN?.trim();
  }

  private async request<T>(path: string, method: GitHubMethod = "GET", body?: object): Promise<T> {
    const token = this.token();
    if (token) {
      const response = await fetch(`https://api.github.com/${path}`, {
        method,
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${token}`,
          "x-github-api-version": "2022-11-28",
          ...(body ? { "content-type": "application/json" } : {})
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(10_000)
      });
      if (!response.ok) throw new GithubStatusError(response.status);
      return await response.json() as T;
    }
    try {
      const args = ["api", path];
      if (body) args.push("--method", method, "--input", "-");
      const sourceEnv = this.options.env ?? process.env;
      const ghEnv: NodeJS.ProcessEnv = {};
      for (const key of ["PATH", "HOME", "USER", "LANG", "LC_ALL", "TERM", "TMPDIR", "GH_TOKEN", "GITHUB_TOKEN", "GH_CONFIG_DIR", "GH_HOST"]) {
        if (sourceEnv[key] !== undefined) ghEnv[key] = sourceEnv[key];
      }
      return JSON.parse(execFileSync("gh", args, {
        shell: false, timeout: 10_000, encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
        env: ghEnv, input: body ? JSON.stringify(body) : undefined,
        stdio: ["pipe", "pipe", "pipe"]
      })) as T;
    } catch (error) {
      const stderr = (error as { stderr?: string }).stderr;
      const status = typeof stderr === "string" ? /\(HTTP (\d{3})\)/.exec(stderr)?.[1] : null;
      if (status) throw new GithubStatusError(Number(status));
      throw error;
    }
  }

  private repoPath(manifest: FactoryManifest): string {
    const repo = manifest.product.repo;
    if (repo.split("/").some((part) => part === "." || part === "..")) {
      throw new FactoryHttpError(400, "invalid_manifest", "Use a GitHub owner and repository name.");
    }
    return `repos/${repo}`;
  }

  private async listPages<T>(endpoint: string, state: "open" | "all", stop?: (entry: T) => boolean): Promise<T[]> {
    const items: T[] = [];
    for (let page = 1; ; page++) {
      const url = `${endpoint}?state=${state}&per_page=100${page === 1 ? "" : `&page=${page}`}`;
      const batch = await this.request<T[]>(url);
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
        source: this.token() ? "github_api" : "gh_cli"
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
          await this.request(`${repo}/labels/${encodeURIComponent(name)}`);
          return true;
        } catch (error) {
          if (error instanceof GithubStatusError && error.status === 404) return false;
          throw error;
        }
      },
      create: async (name) => {
        try {
          await this.request(`${repo}/labels`, "POST", { name, color: "1f4d3a" });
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
        const result = await this.request<RawLabel[]>(`${repo}/issues/${number}/labels`, "POST", { labels });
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
          !("pull_request" in item) && !!item.body?.includes(marker)
        );
        const item = existing ?? await this.request<RawIssue>(endpoint, "POST", { title: card.title, body: publishedBody(card) });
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
    } catch {
      return 0;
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
    const existing = issues.find((item) => item.body.includes(cardMarker(card.id)));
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
}

export function createGithub(store: FactoryStore, options: GatewayOptions = {}): GithubGateway {
  const mode = options.mode ?? ((options.env ?? process.env).FACTORY_MODE === "demo" ? "demo" : "live");
  return mode === "demo" ? new DemoGithubGateway(store) : new LiveGithubGateway(store, options);
}
