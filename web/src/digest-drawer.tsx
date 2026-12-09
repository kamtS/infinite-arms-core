import { useEffect, useState } from "react";
import type { DigestPreviewResponse, DigestSendResponse } from "@infinite-arms/shared";
import { api, errorMessage } from "./api";
import { transportSentence } from "./copy";
import { Banner, Dialog } from "./dialog";

export function DigestDrawer({
  productSlug,
  onClose
}: {
  productSlug: string;
  onClose: () => void;
}) {
  const [cadence, setCadence] = useState<"daily" | "weekly">("daily");
  const [tab, setTab] = useState<"preview" | "markdown">("preview");
  const [preview, setPreview] = useState<DigestPreviewResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState<DigestSendResponse | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setSent(null);
    void api.digestPreview(productSlug, cadence).then(
      (next) => {
        if (!cancelled) setPreview(next);
      },
      (err: unknown) => {
        if (!cancelled) {
          setPreview(null);
          setError(errorMessage(err));
        }
      }
    ).finally(() => {
      if (!cancelled) setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [productSlug, cadence]);

  async function send() {
    if (!preview || preview.transport === "off") return;
    setSending(true);
    setError(null);
    try {
      const result = await api.digestSend(productSlug, cadence);
      setSent(result);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSending(false);
    }
  }

  const off = preview?.transport === "off";
  const sentence = preview ? transportSentence(preview.transport) : "";

  return (
    <Dialog className="drawer wide" title="Digest" busy={sending} onClose={onClose}>
      <div className="stack">
        <div className="segmented" role="group" aria-label="Cadence">
          <button type="button" aria-pressed={cadence === "daily"} onClick={() => setCadence("daily")}>
            Daily
          </button>
          <button type="button" aria-pressed={cadence === "weekly"} onClick={() => setCadence("weekly")}>
            Weekly
          </button>
        </div>
        <div className="segmented" role="group" aria-label="Digest format">
          <button type="button" aria-pressed={tab === "preview"} onClick={() => setTab("preview")}>
            Preview
          </button>
          <button type="button" aria-pressed={tab === "markdown"} onClick={() => setTab("markdown")}>
            Markdown
          </button>
        </div>
        <Banner message={error} />
        {loading ? <p className="hint">Preparing the digest…</p> : null}
        {preview && tab === "preview" ? (
          <iframe className="digest-frame" sandbox="" srcDoc={preview.html} title="Digest preview" />
        ) : null}
        {preview && tab === "markdown" ? <pre className="artifact">{preview.markdown}</pre> : null}
        {preview ? (
          <div className="stack tight">
            <p>{sentence}</p>
            {preview.transportNote && preview.transportNote !== sentence ? (
              <p className="hint">{preview.transportNote}</p>
            ) : null}
          </div>
        ) : null}
        {sent ? (
          <p role="status">
            {sent.status === "sent" ? "Sent." : sent.status === "not_configured" ? "Not configured." : "Send failed."} {sent.detail}
          </p>
        ) : null}
        <button type="button" className="primary" disabled={!preview || off || sending || loading} onClick={() => void send()}>
          {sending ? "Sending…" : "Send now"}
        </button>
        {off ? <p className="hint">{preview?.transportNote || "Email is not configured."}</p> : null}
      </div>
    </Dialog>
  );
}
