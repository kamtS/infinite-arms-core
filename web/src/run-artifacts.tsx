import { useEffect, useRef, useState, type ReactNode } from "react";
import type { ArtifactName, BundleSuggestion, Card, Run, RunArtifacts, UpdateCardRequest } from "@infinite-arms/shared";
import { api, errorMessage } from "./api";
import { Banner } from "./dialog";

const ARTIFACTS: Array<{ name: ArtifactName; label: string }> = [
  { name: "plan", label: "Plan" },
  { name: "pr_preview", label: "PR Preview" },
  { name: "diff", label: "Diff" },
  { name: "verification", label: "Verification" },
  { name: "verdict", label: "Critic" }
];

// A blocked run or retry can be newer than the plan awaiting sign-off.
export function artifactSource(card: Card, run: Run, name: ArtifactName): string {
  return name === "plan" && card.planApproval !== "none" && card.planRunId ? card.planRunId : run.id;
}

export function RunArtifactsPanel({ card, run, artifacts, busy, onApprove }: {
  card: Card;
  run: Run;
  artifacts: RunArtifacts | null;
  busy: boolean;
  onApprove: (body: UpdateCardRequest) => void;
}) {
  const [tab, setTab] = useState<ArtifactName | null>(null);
  const [bundleId, setBundleId] = useState<string | null>(null);
  const selected = tab ?? (card.planApproval === "pending" || !artifacts?.pr_preview ? "plan" : "pr_preview");
  const source = artifactSource(card, run, selected);
  const available = source !== run.id || Boolean(artifacts?.[selected]);

  return (
    <section className="stack">
      <h3>Artifacts</h3>
      <div className="segmented" role="group" aria-label="Artifacts">
        {ARTIFACTS.map((item) => (
          <button key={item.name} type="button" aria-pressed={selected === item.name} onClick={() => setTab(item.name)}>
            {item.label}
          </button>
        ))}
      </div>
      {available ? (
        <ArtifactText
          key={`${source}/${selected}`}
          source={source}
          name={selected}
          busy={busy}
          onApprove={selected === "plan" && card.planApproval === "pending"
            ? () => onApprove({
              planApproval: "approved",
              ...(card.planRunId ? { planRunId: source } : {}),
              ...(bundleId ? { bundleCardId: bundleId } : {})
            })
            : undefined}
          before={selected === "plan" && card.planApproval === "pending"
            ? <BundleSuggestions cardId={card.id} selected={bundleId} onSelect={setBundleId} />
            : undefined}
        />
      ) : (
        <p className="hint">{artifacts ? "Not written yet." : "Artifacts unavailable."}</p>
      )}
    </section>
  );
}

/** Other open cards that touch the same code. A person picks at most one; it joins the approved scope. */
function BundleSuggestions({ cardId, selected, onSelect }: {
  cardId: string;
  selected: string | null;
  onSelect: (id: string | null) => void;
}) {
  const [suggestions, setSuggestions] = useState<BundleSuggestion[]>([]);
  const selectedRef = useRef(selected);
  selectedRef.current = selected;

  useEffect(() => {
    let cancelled = false;
    // A selection that is no longer offered must not be sent invisibly with the approval.
    const apply = (list: BundleSuggestion[]) => {
      if (cancelled) return;
      setSuggestions(list);
      if (selectedRef.current && !list.some((item) => item.id === selectedRef.current)) onSelect(null);
    };
    void api.bundleSuggestions(cardId).then((value) => apply(value.suggestions), () => apply([]));
    return () => { cancelled = true; };
  }, [cardId, onSelect]);

  if (suggestions.length === 0) return null;
  return (
    <fieldset className="stack tight">
      <legend>Carry-along cards (optional)</legend>
      <p className="hint">These cards touch the same code. Pick one to build together; it joins the approved scope.</p>
      {suggestions.map((item) => (
        <label key={item.id}>
          <input
            type="checkbox"
            checked={selected === item.id}
            onChange={(event) => onSelect(event.target.checked ? item.id : null)}
          />{" "}
          {item.title} (Size {item.size}, shares {item.sharedPaths.join(", ")})
        </label>
      ))}
    </fieldset>
  );
}

function ArtifactText({ source, name, busy, onApprove, before }: {
  source: string;
  name: ArtifactName;
  busy: boolean;
  onApprove?: () => void;
  before?: ReactNode;
}) {
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void api.artifact(source, name).then(
      (value) => { if (!cancelled) setText(value); },
      (err: unknown) => { if (!cancelled) setError(errorMessage(err)); }
    );
    return () => { cancelled = true; };
  }, [source, name]);

  if (error) return <Banner message={error} />;
  if (text === null) return <p className="hint">Loading…</p>;
  return (
    <>
      <pre className={name === "diff" ? "artifact clip" : "artifact"}>{text}</pre>
      {onApprove ? before : null}
      {onApprove ? (
        <button type="button" onClick={onApprove} disabled={busy || !text.trim()}>Approve plan</button>
      ) : null}
    </>
  );
}
