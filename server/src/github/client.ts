import { execFile } from "node:child_process";
import { scrubEnv } from "../providers/cli.js";

type GitHubMethod = "GET" | "POST";
const TIMEOUT_MS = 10_000;

export class GithubStatusError extends Error {
  constructor(readonly status: number) { super(`GitHub returned ${status}`); }
}

/** REST and gh expose the same JSON and HTTP status contract to the gateway. */
export class GithubClient {
  constructor(private readonly env: NodeJS.ProcessEnv) {}

  private get token() {
    return this.env.GH_TOKEN?.trim() || this.env.GITHUB_TOKEN?.trim();
  }

  get source() {
    return this.token ? "github_api" : "gh_cli";
  }

  async request<T>(path: string, method: GitHubMethod = "GET", body?: object): Promise<T> {
    const token = this.token;
    if (!token) return JSON.parse(await this.gh(path, method, body)) as T;
    const response = await fetch(`https://api.github.com/${path}`, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "x-github-api-version": "2022-11-28",
        ...(body ? { "content-type": "application/json" } : {})
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    if (!response.ok) throw new GithubStatusError(response.status);
    return await response.json() as T;
  }

  private gh(path: string, method: GitHubMethod, body?: object): Promise<string> {
    const args = ["api", path];
    if (body) args.push("--method", method, "--input", "-");
    // gh can take seconds per page. Keep the HTTP server and run events responsive.
    return new Promise((resolve, reject) => {
      const child = execFile("gh", args, {
        shell: false, timeout: TIMEOUT_MS, encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
        env: scrubEnv(this.env, ["GH_CONFIG_DIR", "GH_HOST"], { GH_PROMPT_DISABLED: "1" })
      }, (error, stdout, stderr) => {
        if (!error) return resolve(stdout);
        const status = /\(HTTP (\d{3})\)/.exec(stderr)?.[1];
        reject(status ? new GithubStatusError(Number(status)) : error);
      });
      // An early exit can close stdin while a large issue body is being written.
      child.stdin?.on("error", reject);
      child.stdin?.end(body ? JSON.stringify(body) : undefined);
    });
  }
}
