import { useEffect, useState } from "react";
import type { ArtifactName, Card, Run, RunArtifacts, UpdateCardRequest } from "@infinite-arms/shared";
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
            ? () => onApprove({ planApproval: "approved", ...(card.planRunId ? { planRunId: source } : {}) })
            : undefined}
        />
      ) : (
        <p className="hint">{artifacts ? "Not written yet." : "Artifacts unavailable."}</p>
      )}
    </section>
  );
}

function ArtifactText({ source, name, busy, onApprove }: {
  source: string;
  name: ArtifactName;
  busy: boolean;
  onApprove?: () => void;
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
      {onApprove ? (
        <button type="button" onClick={onApprove} disabled={busy || !text.trim()}>Approve plan</button>
      ) : null}
    </>
  );
}
