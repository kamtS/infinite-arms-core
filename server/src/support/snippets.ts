import type { FactoryManifest, SupportSnippetsResponse } from "@infinite-arms/shared";

function escapeAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function buildSupportSnippets(manifest: FactoryManifest): SupportSnippetsResponse {
  const { product, support } = manifest;
  const widget = support.widget;
  const accentAttr = widget.accentColor ? `\n  data-accent="${escapeAttr(widget.accentColor)}"` : "";
  const inheritFontsAttr = widget.inheritFonts && widget.theme !== "host" ? `\n  data-inherit-fonts="true"` : "";
  const commonAttrs = [
    `data-endpoint="/api/support"`,
    `data-product="${escapeAttr(product.name)}"`,
    `data-label="${escapeAttr(widget.label)}"`,
    `data-branding="${widget.branding}"`,
    `data-theme="${widget.theme}"`
  ].join("\n  ");

  const htmlDropdown = `<!-- 1. Place the trigger inside your header or help menu -->
<button type="button" data-ia-support>
  ${escapeAttr(widget.label)}
</button>

<!-- 2. Load the isolated Shadow DOM widget (drops down on desktop, bottom sheet on mobile) -->
<script
  defer
  src="/widget/support.js"
  data-trigger="dropdown"
  ${commonAttrs}${inheritFontsAttr}${accentAttr}
></script>`;

  const htmlFloating = `<!-- Floating corner pill (respects mobile safe-area insets and virtual keyboards) -->
<script
  defer
  src="/widget/support.js"
  data-trigger="floating"
  data-position="${widget.position}"
  ${commonAttrs}${inheritFontsAttr}${accentAttr}
></script>`;

  const nextjsRoute = `// app/api/support/route.ts
// Keep GITHUB_SUPPORT_TOKEN (fine-grained PAT: Issues read/write on ${product.repo} only) server-side.
import { createSupportRelayHandler } from "@infinite-arms/server/support-relay";

const handler = createSupportRelayHandler({
  repo: ${JSON.stringify(product.repo)},
  githubToken: process.env.GITHUB_SUPPORT_TOKEN!,
  sourceLabel: ${JSON.stringify(support.sourceLabel)},
  requireIdentity: ${String(support.requireIdentity)},
  allowedOrigins: [process.env.NEXT_PUBLIC_APP_ORIGIN!],
  // Optional: attach your signed-in user so Infinite Arms groups reports cleanly.
  // resolveReporter: async (req) => ({ id: session.user.id, name: session.user.name, org: session.org }),
  // For anonymous traffic, supply a client key verified by your hosting platform.
  // Never use raw X-Forwarded-For or CF-Connecting-IP from an untrusted request.
  // resolveClientKey: async (req) => trustedClientIp(req),
});

export const POST = handler;
export const OPTIONS = handler;`;

  const expressRoute = `// Express handler wired to ${product.repo} (keep GITHUB_SUPPORT_TOKEN server-side)
import { createSupportRelayHandler } from "@infinite-arms/server/support-relay";

const supportRelay = createSupportRelayHandler({
  repo: ${JSON.stringify(product.repo)},
  githubToken: process.env.GITHUB_SUPPORT_TOKEN!,
  sourceLabel: ${JSON.stringify(support.sourceLabel)},
  requireIdentity: ${String(support.requireIdentity)},
  allowedOrigins: [process.env.APP_ORIGIN!],
  // This header is set by the bridge below, not copied from the browser.
  resolveClientKey: (request) => request.headers.get("x-ia-verified-client-ip"),
});

app.post("/api/support", async (req, res) => {
  const webReq = new Request(\`\${req.protocol}://\${req.get("host")}\${req.originalUrl}\`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: req.get("origin") ?? "",
      "x-ia-verified-client-ip": req.ip ?? req.socket.remoteAddress ?? "",
    },
    body: JSON.stringify(req.body),
  });
  const webRes = await supportRelay(webReq);
  res.status(webRes.status).type("application/json").send(await webRes.text());
});`;

  const cloudflareWorker = `// Standalone Cloudflare Worker relay for static sites or local-only Infinite Arms
// Set secret: wrangler secret put GITHUB_SUPPORT_TOKEN
export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") ?? "";
    const allowed = (env.ALLOWED_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    const cors = allowed.includes(origin)
      ? { "Access-Control-Allow-Origin": origin, "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type" }
      : {};
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: cors });
    if (allowed.length && !allowed.includes(origin)) return new Response("Forbidden origin", { status: 403 });

    const data = await request.json();
    if (data.honeypot) return Response.json({ ok: true, status: "ignored" }, { status: 202, headers: cors });
    const title = String(data.title ?? "").trim().slice(0, 160);
    const current = String(data.currentState ?? "").trim().slice(0, 4000);
    if (title.length < 4 || current.length < 6) return Response.json({ error: "Add a title and details." }, { status: 400, headers: cors });

    const route = typeof data.context?.route === "string" ? data.context.route.split(/[?#]/)[0] : "";
    const body = [
      \`**TL;DR**\\n\${title}\`,
      \`**Current state**\\n\${current}\`,
      data.expectedOutcome ? \`**Expected outcome**\\n\${String(data.expectedOutcome).trim().slice(0, 2000)}\` : "",
      route ? \`<details><summary>Device &amp; context</summary>\\n\\n- Route: \\\`\${route}\\\`\\n- Viewport: \${data.context?.viewport ?? ""}\\n</details>\` : "",
      \`---\\nsource: support-widget\\ntype: \${data.kind ?? "bug"}\`
    ].filter(Boolean).join("\\n\\n");

    const gh = await fetch("https://api.github.com/repos/${product.repo}/issues", {
      method: "POST",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: \`Bearer \${env.GITHUB_SUPPORT_TOKEN}\`,
        "Content-Type": "application/json",
        "User-Agent": "infinite-arms-support-worker"
      },
      body: JSON.stringify({ title, body })
    });
    if (!gh.ok) return Response.json({ error: "Could not submit ticket." }, { status: 502, headers: cors });
    const issue = await gh.json();
    return Response.json({ ok: true, issueNumber: issue.number, issueUrl: issue.html_url, status: "created" }, { status: 201, headers: cors });
  }
};`;

  return {
    productSlug: product.slug,
    productName: product.name,
    repo: product.repo,
    support,
    widgetScriptPath: "/widget/support.js",
    snippets: {
      htmlDropdown,
      htmlFloating,
      nextjsRoute,
      expressRoute,
      cloudflareWorker
    }
  };
}
