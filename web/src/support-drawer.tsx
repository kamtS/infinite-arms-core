import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import {
  SUPPORT_BRANDING_MODES,
  SUPPORT_EFFORTS,
  SUPPORT_IMPACTS,
  SUPPORT_SINK_KINDS,
  SUPPORT_TICKET_KINDS,
  SUPPORT_TRIAGE_MODES,
  SUPPORT_TRIGGER_MODES,
  SUPPORT_WIDGET_POSITIONS,
  SUPPORT_WIDGET_THEMES
} from "@infinite-arms/shared";
import type {
  Card,
  SupportBrandingMode,
  SupportConfig,
  SupportEffort,
  SupportImpact,
  SupportSinkKind,
  SupportSnippetsResponse,
  SupportTicketKind,
  SupportTriageMode,
  SupportTriggerMode,
  SupportWidgetPosition,
  SupportWidgetTheme
} from "@infinite-arms/shared";
import { api, errorMessage } from "./api";
import { Banner, Dialog } from "./dialog";

type SnippetTab = "htmlDropdown" | "htmlFloating" | "nextjsRoute" | "expressRoute" | "cloudflareWorker";

const TRIAGE_MODE_LABELS: Record<SupportTriageMode, string> = {
  off: "Off — raw tickets land in Intake",
  "group-and-score": "Group & score (default)",
  "auto-plan-quick-wins": "Auto-plan quick wins",
  "auto-plan-all": "Auto-plan all valid tickets"
};

const WIDGET_THEME_LABELS: Record<SupportWidgetTheme, string> = {
  auto: "Editorial (auto light/dark)",
  host: "Match host app (fonts & colors)",
  light: "Editorial light",
  dark: "Editorial dark"
};

const SNIPPET_TABS: Array<{ id: SnippetTab; label: string }> = [
  { id: "htmlDropdown", label: "Dropdown button" },
  { id: "htmlFloating", label: "Floating pill" },
  { id: "nextjsRoute", label: "Next.js relay" },
  { id: "expressRoute", label: "Express relay" },
  { id: "cloudflareWorker", label: "Cloudflare Worker" }
];

export function SupportDrawer({
  productSlug,
  productName,
  repo,
  support,
  onClose,
  onSaveSupport,
  onCardCaptured
}: {
  productSlug: string;
  productName: string;
  repo: string;
  support: SupportConfig;
  onClose: () => void;
  onSaveSupport: (support: SupportConfig) => Promise<void>;
  onCardCaptured: (card: Card) => void;
}) {
  const [draft, setDraft] = useState<SupportConfig>(() => structuredClone(support));
  const [snippets, setSnippets] = useState<SupportSnippetsResponse | null>(null);
  const [snippetTab, setSnippetTab] = useState<SnippetTab>(
    support.widget.trigger === "dropdown" ? "htmlDropdown" : "htmlFloating"
  );
  const [copied, setCopied] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Interactive test ticket state
  const [testKind, setTestKind] = useState<SupportTicketKind>("bug");
  const [testTitle, setTestTitle] = useState("");
  const [testDesc, setTestDesc] = useState("");
  const [testRoute, setTestRoute] = useState("/checkout");
  const [testBusy, setTestBusy] = useState(false);
  const [testNotice, setTestNotice] = useState<string | null>(null);

  useEffect(() => {
    setDraft(structuredClone(support));
  }, [support]);

  useEffect(() => {
    let active = true;
    void api.supportSnippets(productSlug)
      .then((res) => { if (active) setSnippets(res); })
      .catch((err) => { if (active) setError(errorMessage(err)); });
    return () => { active = false; };
  }, [productSlug, support]);

  async function save(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError(null);
    try {
      await onSaveSupport(draft);
      const refreshed = await api.supportSnippets(productSlug);
      setSnippets(refreshed);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  async function copySnippet() {
    const code = snippets?.snippets[snippetTab];
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setError("Could not access clipboard. Select and copy the snippet directly.");
    }
  }

  async function sendTestTicket(event: FormEvent) {
    event.preventDefault();
    if (!testTitle.trim() || !testDesc.trim()) return;
    setTestBusy(true);
    setError(null);
    setTestNotice(null);
    try {
      const res = await api.submitSupportTicket(productSlug, {
        kind: testKind,
        title: testTitle.trim(),
        currentState: testDesc.trim(),
        context: {
          route: testRoute.trim() || "/",
          viewport: `${window.innerWidth}x${window.innerHeight} @${window.devicePixelRatio || 1}x`,
          pointer: "fine",
          platform: "Infinite Arms preview"
        }
      });
      onCardCaptured(res.card);
      setTestNotice(
        res.grouped
          ? `Grouped onto "${res.card.title}" (report #${res.triage.reportCount} · ${res.triage.triageReason}).`
          : `Created Intake card (${res.triage.triageReason}${res.autoPlanEligible ? " · eligible for auto-plan" : ""}).`
      );
      setTestTitle("");
      setTestDesc("");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setTestBusy(false);
    }
  }

  return (
    <Dialog
      className="drawer wide"
      title={`Support widget — ${productName}`}
      subtitle={`Drop-in Shadow DOM button wired to ${repo}, with automatic grouping and Impact × Effort triage.`}
      busy={saving || testBusy}
      onClose={onClose}
    >
      <div className="stack">
        <Banner message={error} />

        <form className="stack" onSubmit={(e) => void save(e)}>
          <div className="section-head">
            <h3>Triage dial &amp; intake</h3>
            <label className="check">
              <input
                type="checkbox"
                checked={draft.enabled}
                onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })}
              />
              Enabled
            </label>
          </div>

          <div className="split">
            <label className="field">
              Ticket sink
              <select
                value={draft.sink}
                onChange={(e) => setDraft({ ...draft, sink: e.target.value as SupportSinkKind })}
              >
                {SUPPORT_SINK_KINDS.map((kind) => (
                  <option key={kind} value={kind}>
                    {kind === "github-issues" ? "GitHub Issues" : "Built-in SQLite"}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              Triage automation
              <select
                value={draft.triage.mode}
                onChange={(e) =>
                  setDraft({ ...draft, triage: { ...draft.triage, mode: e.target.value as SupportTriageMode } })
                }
              >
                {SUPPORT_TRIAGE_MODES.map((mode) => (
                  <option key={mode} value={mode}>
                    {TRIAGE_MODE_LABELS[mode]}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <div className="split">
            <label className="field">
              Quick-win min impact
              <select
                value={draft.triage.minImpactForAutoPlan}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    triage: { ...draft.triage, minImpactForAutoPlan: e.target.value as SupportImpact }
                  })
                }
              >
                {SUPPORT_IMPACTS.map((item) => (
                  <option key={item} value={item}>{item}</option>
                ))}
              </select>
            </label>
            <label className="field">
              Quick-win max effort
              <select
                value={draft.triage.maxEffortForAutoPlan}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    triage: { ...draft.triage, maxEffortForAutoPlan: e.target.value as SupportEffort }
                  })
                }
              >
                {SUPPORT_EFFORTS.map((item) => (
                  <option key={item} value={item}>{item}</option>
                ))}
              </select>
            </label>
          </div>

          <div className="split">
            <label className="field">
              Min reports to auto-plan
              <input
                type="number"
                min={1}
                max={100}
                value={draft.triage.minReportsForAutoPlan}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    triage: { ...draft.triage, minReportsForAutoPlan: Math.max(1, Number(e.target.value) || 1) }
                  })
                }
              />
            </label>
            <label className="field">
              Max auto-plans / hour
              <input
                type="number"
                min={0}
                max={100}
                value={draft.triage.maxAutoPlansPerHour}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    triage: { ...draft.triage, maxAutoPlansPerHour: Math.max(0, Number(e.target.value) || 0) }
                  })
                }
              />
            </label>
          </div>

          <div className="section-head">
            <h3>Widget appearance</h3>
          </div>

          <div className="split">
            <label className="field">
              Trigger style
              <select
                value={draft.widget.trigger}
                onChange={(e) => {
                  const trigger = e.target.value as SupportTriggerMode;
                  setDraft({ ...draft, widget: { ...draft.widget, trigger } });
                  setSnippetTab(trigger === "dropdown" ? "htmlDropdown" : "htmlFloating");
                }}
              >
                {SUPPORT_TRIGGER_MODES.map((mode) => (
                  <option key={mode} value={mode}>
                    {mode === "dropdown" ? "Header / menu dropdown" : "Floating pill"}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              Floating position
              <select
                value={draft.widget.position}
                onChange={(e) =>
                  setDraft({ ...draft, widget: { ...draft.widget, position: e.target.value as SupportWidgetPosition } })
                }
              >
                {SUPPORT_WIDGET_POSITIONS.map((pos) => (
                  <option key={pos} value={pos}>{pos}</option>
                ))}
              </select>
            </label>
          </div>

          <div className="split">
            <label className="field">
              Button label
              <input
                maxLength={32}
                value={draft.widget.label}
                onChange={(e) => setDraft({ ...draft, widget: { ...draft.widget, label: e.target.value } })}
              />
            </label>
            <label className="field">
              Branding footer
              <select
                value={draft.widget.branding}
                onChange={(e) =>
                  setDraft({ ...draft, widget: { ...draft.widget, branding: e.target.value as SupportBrandingMode } })
                }
              >
                {SUPPORT_BRANDING_MODES.map((b) => (
                  <option key={b} value={b}>
                    {b === "subtle" ? "Subtle (Powered by Infinite Arms)" : "Off"}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <div className="split">
            <label className="field">
              Widget theme
              <select
                value={draft.widget.theme}
                onChange={(e) => {
                  const theme = e.target.value as SupportWidgetTheme;
                  setDraft({
                    ...draft,
                    widget: {
                      ...draft.widget,
                      theme,
                      inheritFonts: theme === "host" ? true : draft.widget.inheritFonts
                    }
                  });
                }}
              >
                {SUPPORT_WIDGET_THEMES.map((item) => (
                  <option key={item} value={item}>
                    {WIDGET_THEME_LABELS[item]}
                  </option>
                ))}
              </select>
            </label>
            <label className="check" style={{ alignSelf: "end", paddingBottom: "8px" }}>
              <input
                type="checkbox"
                checked={draft.widget.theme === "host" || draft.widget.inheritFonts}
                disabled={draft.widget.theme === "host"}
                onChange={(e) =>
                  setDraft({ ...draft, widget: { ...draft.widget, inheritFonts: e.target.checked } })
                }
              />
              Inherit host fonts
            </label>
          </div>

          <div className="split">
            <label className="field">
              Accent hex (optional)
              <input
                placeholder="#1f4d3a"
                value={draft.widget.accentColor ?? ""}
                onChange={(e) =>
                  setDraft({ ...draft, widget: { ...draft.widget, accentColor: e.target.value.trim() || null } })
                }
              />
            </label>
            <label className="check" style={{ alignSelf: "end", paddingBottom: "8px" }}>
              <input
                type="checkbox"
                checked={draft.requireIdentity}
                onChange={(e) => setDraft({ ...draft, requireIdentity: e.target.checked })}
              />
              Require signed-in reporter
            </label>
          </div>

          <button type="submit" className="primary" disabled={saving}>
            {saving ? "Saving…" : "Save support settings"}
          </button>
        </form>

        <hr className="rule" />

        <div className="stack">
          <div className="section-head">
            <h3>Drop-in embed &amp; server relay</h3>
            <button type="button" onClick={() => void copySnippet()} disabled={!snippets}>
              {copied ? "Copied" : "Copy snippet"}
            </button>
          </div>
          <p className="hint">
            Keep your GitHub token strictly on the server relay — never in the browser. For public GitHub repos,
            remember submitted issues are public; use a private repo or Built-in sink for private support queues.
          </p>
          <div className="snippet-tabs" role="tablist" aria-label="Integration snippets">
            {SNIPPET_TABS.map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={snippetTab === tab.id}
                className={snippetTab === tab.id ? "toggle active" : "ghost"}
                onClick={() => setSnippetTab(tab.id)}
              >
                {tab.label}
              </button>
            ))}
          </div>
          <pre className="artifact">{snippets ? snippets.snippets[snippetTab] : "Loading snippets…"}</pre>
        </div>

        <hr className="rule" />

        <form className="stack" onSubmit={(e) => void sendTestTicket(e)}>
          <div className="section-head">
            <h3>Test triage &amp; grouping</h3>
          </div>
          <p className="hint">
            Submit a test ticket (or two similar ones) to verify grouping, Impact × Effort scoring, and quick-win detection.
          </p>
          {testNotice ? <p className="summary-block">{testNotice}</p> : null}
          <div className="split">
            <label className="field">
              Kind
              <select value={testKind} onChange={(e) => setTestKind(e.target.value as SupportTicketKind)}>
                {SUPPORT_TICKET_KINDS.map((k) => (
                  <option key={k} value={k}>{k}</option>
                ))}
              </select>
            </label>
            <label className="field">
              Route
              <input value={testRoute} onChange={(e) => setTestRoute(e.target.value)} placeholder="/checkout" />
            </label>
          </div>
          <label className="field">
            Title
            <input
              value={testTitle}
              onChange={(e) => setTestTitle(e.target.value)}
              placeholder="e.g. Checkout button clipped on mobile viewport"
              required
            />
          </label>
          <label className="field">
            What happened
            <textarea
              rows={3}
              value={testDesc}
              onChange={(e) => setTestDesc(e.target.value)}
              placeholder="Describe what the user saw so triage can score impact and effort."
              required
            />
          </label>
          <button type="submit" disabled={testBusy || !testTitle.trim() || !testDesc.trim()}>
            {testBusy ? "Triaging…" : "Send test ticket"}
          </button>
        </form>
      </div>
    </Dialog>
  );
}
