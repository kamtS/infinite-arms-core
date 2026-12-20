import { buildDefaultManifest, type Run } from "@infinite-arms/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createStore } from "../../server/src/store/db.js";
import { createDigest } from "../../server/src/digest/render.js";
import { renderTemplate } from "../../server/src/digest/template.js";
import { selectTransport } from "../../server/src/digest/transport.js";

const manifest = buildDefaultManifest({
  slug: "work", name: 'Work & "Friends"', repo: "test/work", checkout: "/tmp/work", defaultBranch: "main"
});
const mail = {
  RESEND_API_KEY: "test-mail-key", MAIL_FROM: "Infinite Arms <digest@sample.test>",
  FACTORY_DIGEST_TO: "someone@sample.test, someone-else@sample.test"
};

afterEach(() => vi.unstubAllGlobals());

describe("Infinite Arms digest", () => {
  it("limits memory and log delivery to loopback even when Resend is configured", () => {
    for (const choice of ["memory", "log"]) {
      const env = { ...mail, MAIL_TRANSPORT: choice };
      for (const host of ["127.0.0.1", "localhost", "::1"]) {
        expect(selectTransport(manifest, host, env).type).toBe(choice);
      }
      expect(selectTransport(manifest, "0.0.0.0", env).type).toBe("off");
    }
    expect(selectTransport(manifest, "127.0.0.1", mail).type).toBe("resend");
    expect(selectTransport(manifest, "127.0.0.1", { ...mail, MAIL_FROM: "bad@address" }).type).toBe("off");
    expect(selectTransport(manifest, "127.0.0.1", { ...mail, MAIL_TRANSPORT: "smtp" }).type).toBe("off");
  });

  it("uses local calendar days and escapes HTML without including raw content or sensitive fields", () => {
    const store = createStore(":memory:");
    store.upsertProduct(manifest);
    const now = new Date("2026-12-09T14:00:00.000Z");
    try {
      store.createCard({
        id: "card", productSlug: "work", boardId: "global", column: "in_review", kind: "feature",
        priority: "high", title: "Hello <img src=x> ANTHROPIC_API_KEY sk-123456789 firebase/.env.local",
        body: "Private body contents", paths: ["firebase/.env.local"], issue: null, route: manifest.route,
        labelSync: "not-applicable"
      });
      const run: Run = {
        id: "run", cardId: "card", productSlug: "work", mode: "full", dryRun: false, status: "pr_ready",
        route: manifest.route, branch: "factory/work", worktree: "/private/worktree", baseSha: "base", headSha: "head",
        prUrl: "https://github.com/test/work/pull/3?auth=token", verdict: "PASS", error: "Private raw error",
        createdAt: "2026-12-09T13:05:00.000Z", startedAt: "2026-12-09T13:05:00.000Z",
        finishedAt: "2026-12-09T13:30:00.000Z"
      };
      store.createRun(run);
      store.createCard({
        id: "older", productSlug: "work", boardId: "global", column: "building", kind: "bug",
        priority: "none", title: "Older building card", body: "", paths: [], issue: null, route: manifest.route,
        labelSync: "not-applicable"
      });
      store.createRun({ ...run, id: "old", cardId: "older", status: "failed", finishedAt: "2026-12-09T12:59:59.999Z", verdict: "FAIL" });
      store.createCard({
        id: "intake", productSlug: "work", boardId: "global", column: "intake", kind: "feature",
        priority: "none", title: "Someday idea", body: "", paths: [], issue: null, route: manifest.route,
        labelSync: "not-applicable"
      });
      const service = createDigest(store, { env: {} });
      const daily = service.preview(manifest, "daily", now);
      const weekly = service.preview(manifest, "weekly", now);
      expect(daily.windowLabel).toBe("10 Dec 2026");
      expect(weekly.windowLabel).toBe("4 Dec 2026 to 10 Dec 2026");
      expect(daily.html).toContain("Work &amp; &quot;Friends&quot;");
      expect(daily.html).toContain("&lt;img src=x&gt;");
      expect(daily.markdown).toContain("PASS");
      expect(daily.markdown).not.toContain("FAIL");
      expect(weekly.markdown).toContain("FAIL");
      const headings = [...daily.markdown.matchAll(/^## (.+)$/gm)].map((match) => match[1]);
      expect(headings).toEqual(["Now", "Building", "Shipped", "Later"]);
      const section = (name: string) => daily.markdown.split(`## ${name}`)[1]!.split("\n## ")[0]!;
      expect(section("Now")).toContain("Review complete");
      expect(section("Building")).toContain("Older building card");
      expect(section("Later")).toContain("Someday idea");
      expect(daily.markdown.trimEnd().endsWith("Infinite Arms · One sign-off.")).toBe(true);
      expect(daily.html).toContain("Infinite Arms · One sign-off.");
      for (const value of [daily.markdown, daily.html]) {
        for (const secret of ["ANTHROPIC_API_KEY", "sk-123456789", ".env.local", "Private body", "Private raw", "auth=token", "/private/worktree"]) {
          expect(value).not.toContain(secret);
        }
      }
    } finally {
      store.close();
    }
  });

  it("captures demo digests locally even with live mail settings", async () => {
    const store = createStore(":memory:");
    store.upsertProduct(manifest);
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    try {
      const digest = createDigest(store, { mode: "demo", env: { ...mail, MAIL_TRANSPORT: "resend" } });
      expect(digest.preview(manifest, "daily").transport).toBe("local");
      await expect(digest.send(manifest, "daily")).resolves.toMatchObject({ localCapture: true });
      const remote = createDigest(store, { mode: "demo", env: mail, host: "0.0.0.0" });
      await expect(remote.send(manifest, "weekly")).rejects.toMatchObject({ code: "mail_not_configured" });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      store.close();
    }
  });

  it("loads history only for visible backlog cards", () => {
    const store = createStore(":memory:");
    store.upsertProduct(manifest);
    try {
      for (let i = 0; i < 12; i++) {
        store.createCard({
          id: `later-${i}`, productSlug: "work", boardId: "global", column: "intake", kind: "bug",
          priority: "none", title: `Later ${i}`, body: "", paths: [], issue: null, route: manifest.route,
          labelSync: "not-applicable"
        });
      }
      const history = vi.spyOn(store, "listRunsForCard");
      const result = createDigest(store, { env: {} }).preview(manifest, "daily");
      expect(history).toHaveBeenCalledTimes(10);
      expect(result.markdown).toContain("…and 2 more on the board");
    } finally {
      store.close();
    }
  });

  it("records off, local and Resend attempts and sends clean Resend payloads", async () => {
    const store = createStore(":memory:");
    store.upsertProduct(manifest);
    const fetchSpy = vi.fn()
      .mockResolvedValueOnce(Response.json({ id: "11111111-1111-1111-1111-111111111111" }))
      .mockRejectedValueOnce(new Error("test-mail-key"));
    vi.stubGlobal("fetch", fetchSpy);
    try {
      await expect(createDigest(store, { env: {} }).send(manifest, "daily")).rejects.toMatchObject({
        status: 409, code: "mail_not_configured", message: "Email is not configured. The preview is saved locally."
      });
      await expect(createDigest(store, { env: { MAIL_TRANSPORT: "memory" } }).send(manifest, "daily"))
        .resolves.toMatchObject({ status: "sent", localCapture: true });
      const resend = createDigest(store, { env: mail });
      await expect(resend.send(manifest, "weekly")).resolves.toMatchObject({ status: "sent", localCapture: false });
      await expect(resend.send(manifest, "weekly")).resolves.toMatchObject({ status: "failed", localCapture: false });
      const [url, options] = fetchSpy.mock.calls[0]!;
      expect(url).toBe("https://api.resend.com/emails");
      expect(options.signal).toBeInstanceOf(AbortSignal);
      expect(JSON.parse(options.body)).toMatchObject({ from: mail.MAIL_FROM, to: ["someone@sample.test", "someone-else@sample.test"] });
      expect(store.listOutbox("work").map(({ status }) => status)).toEqual(["failed", "sent", "sent", "not_configured"]);
      expect(JSON.stringify(store.listOutbox("work"))).not.toContain(mail.RESEND_API_KEY);
    } finally {
      store.close();
    }
  });

  it("only links http(s) URLs in digest output", () => {
    const sections = [{
      heading: "Done", note: "n",
      items: [
        { text: "bad", url: "javascript:alert(1)" },
        { text: "data", url: "data:text/html,x" },
        { text: "relative", url: "//example.test/path" },
        { text: "missing separators", url: "https:example.test/path" },
        { text: "invalid host", url: "https://[invalid]" },
        { text: "ok", url: "HTTPS://github.com/o/r/pull/1" },
        { text: "local", url: "http://example.test/check(a)?one=1&two=2" }
      ]
    }];
    const { html, markdown } = renderTemplate("S", "W", sections);
    expect(html).not.toContain("javascript:");
    expect(markdown).not.toContain("data:text");
    expect(html).toContain('href="https://github.com/o/r/pull/1"');
    expect(markdown).toContain("(https://github.com/o/r/pull/1)");
    expect(html).toContain('href="http://example.test/check(a)?one=1&amp;two=2"');
    expect(markdown).toContain("(http://example.test/check\\(a\\)?one=1&two=2)");
    expect(html.match(/<a href=/g)).toHaveLength(2);
    expect(markdown.match(/\[Pull request\]/g)).toHaveLength(2);
  });
});
