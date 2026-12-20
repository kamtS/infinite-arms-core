# Drop-In Support Ticket Module

Infinite Arms Core includes a zero-dependency Shadow DOM support button (`<infinite-arms-support>`) and a tunable **Support Triage** stage so small teams can capture end-user feedback directly inside their products without exposing Infinite Arms or drowning in duplicate tickets.

```
Drop-in Widget  ->  Server Relay / SupportSink (GitHub Issues or Built-in)
                         ->  Support Triage (group duplicates + Impact x Effort)
                         ->  Intake / Optional Quick-Win Plan Card (human sign-off)
```

## 1. Widget Modes & Multi-Device Design

Load `/widget/support.js` (or copy `web/public/widget/support.js` into your product's public directory):

- **Header / menu dropdown (`data-trigger="dropdown"`):** Binds to any `[data-ia-support]` button in your app navigation so the form drops down cleanly from the trigger on desktop/tablet and switches to a bottom sheet on mobile (`< 640px`).
- **Floating pill (`data-trigger="floating"`):** Renders a corner pill (`bottom-right`, `bottom-left`, or `top-right`) that respects `env(safe-area-inset-*)` and accepts `data-bottom-offset` to clear mobile tab bars.
- **CSS isolation & host theming:** Runs inside an open Shadow DOM root (`all: initial`) so host resets cannot break layout. Supports four theme modes:
  - `data-theme="host"` — automatically adopts the host app's `font-family` (body and headings), surface background, border radius, `--primary`/`--accent` variable, and text color (with a built-in WCAG AA luminance contrast guard so text and buttons stay legible).
  - `data-theme="auto"` / `"light"` / `"dark"` — uses Infinite Arms' editorial palette, optionally paired with `data-inherit-fonts="true"`, `data-font="..."`, or `data-accent="#..."`.
  - **CSS custom properties:** Override any token directly from your app stylesheet (`--ia-font`, `--ia-font-heading`, `--ia-bg`, `--ia-muted`, `--ia-ink`, `--ia-ink-soft`, `--ia-hairline`, `--ia-accent`, `--ia-accent-ink`, `--ia-accent-soft`, `--ia-radius`) or at runtime via `window.InfiniteArmsSupport.setTheme({ theme, accent, font })`.
- **Mobile ergonomics:** Uses `visualViewport` height tracking so virtual keyboards do not cover the Submit button, `16px` input font sizing to prevent iOS Safari zoom, `44px+` touch targets, and `sessionStorage` draft persistence.
- **Privacy-safe context:** Automatically attaches the sanitized pathname (query strings and fragments stripped so auth or reset tokens never leak), viewport dimensions, pointer type, and platform family.
- **Subtle branding:** Shows a quiet `Powered by Infinite Arms` footer inside the opened panel (`data-branding="subtle"` by default, or `"off"`).

## 2. Keeping Tokens Off the Browser

Never put a GitHub token in frontend JavaScript. Use the built-in **Support** drawer in the Infinite Arms UI to copy a ready-to-paste server relay for:

- **Next.js App Router** (`createSupportRelayHandler` from `@infinite-arms/server/support-relay`)
- **Express**
- **Standalone Cloudflare Worker** (ideal for static sites or local-only Infinite Arms setups)

Use a fine-grained GitHub token scoped strictly to `Issues: Read and write` on that single repository.

The reusable relay limits anonymous requests to 8 per 15 minutes by default. Without a `resolveClientKey` callback, anonymous requests share one bucket: client-supplied `X-Forwarded-For` and `CF-Connecting-IP` headers are not trusted. Supply a network key only after your host or reverse proxy verifies the source. The Express example uses `req.ip`; configure Express `trust proxy` for your actual proxy before relying on a forwarded address. When `requireIdentity` is true, implement `resolveReporter` using your product's server-side session; the sample cannot infer your product's authentication system.

The reusable relay accepts request bodies up to 32 KiB by default. When `allowedOrigins` is configured, POST requests need an exact matching `Origin` header. The relay and the built-in Express intake each track up to 4,096 active client buckets in memory per handler instance. At capacity, requests for new buckets return 429 until a bucket expires. The Express intake defaults to 20 requests per client per product per 15 minutes.

If you embed the Infinite Arms HTTP app, pass `supportIntake.resolveReporter` to `createHttp`. It receives the Express request (including `req.params.slug`) and may be async. Resolve the reporter from a server-validated session for that product; never copy `req.body.reporter` or a caller-supplied identity header. Without this callback, products with `requireIdentity: true` return 401. The built-in CLI does not have access to product sessions, so those products need a host relay with its own session resolver.

> **Public vs. private repositories:** When using the `github-issues` sink on a public repository, submitted tickets become public GitHub issues. Use a private repository or the `builtin` sink when support tickets must stay private.

## 3. Tunable Support Triage (`support` in `factory.config.json`)

Every product manifest supports an optional `support` block (defaults apply automatically if omitted):

```json
"support": {
  "enabled": true,
  "sink": "github-issues",
  "sourceLabel": "ia:source:support",
  "requireIdentity": false,
  "triage": {
    "mode": "group-and-score",
    "minImpactForAutoPlan": "medium",
    "maxEffortForAutoPlan": "small",
    "minReportsForAutoPlan": 1,
    "maxAutoPlansPerHour": 3,
    "similarityThreshold": 0.45
  },
  "widget": {
    "trigger": "floating",
    "position": "bottom-right",
    "branding": "subtle",
    "label": "Support",
    "accentColor": null
  }
}
```

### Triage Modes

| Mode | Behavior |
| --- | --- |
| `off` | Raw tickets land in Intake without grouping or scoring. |
| `group-and-score` (default) | Deduplicates similar reports onto one card/issue, escalates impact as reports accumulate, flags spam/needs-info, and marks high-impact small fixes as **Quick wins**. |
| `auto-plan-quick-wins` | Everything in `group-and-score`, plus automatically drafts a read-only **Plan Card** when a ticket meets the impact/effort/report thresholds (bounded by `maxAutoPlansPerHour`). Human approval is still required before any build. |
| `auto-plan-all` | Automatically drafts read-only Plan Cards for all non-spam, sufficiently detailed tickets (still bounded by `maxAutoPlansPerHour` and human approval). |
