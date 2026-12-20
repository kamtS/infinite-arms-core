import { useEffect, useRef, useState, type ReactNode } from "react";
import { parsePlanSize, parseSuggestedSplit, planSizeBlocked } from "@infinite-arms/shared";
import type {
  ArtifactName, BundleSuggestion, Card, MaxPlanSize, Run, RunArtifacts, UpdateCardRequest
} from "@infinite-arms/shared";
import { api, errorMessage } from "./api";
import { Banner } from "./dialog";
import { sizeExceptionView, validGrantName } from "./size-exception";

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

export function RunArtifactsPanel({ card, run, artifacts, busy, maxPlanSize, onApprove, onSplit, onGrantException, onWithdrawException }: {
  card: Card;
  run: Run;
  artifacts: RunArtifacts | null;
  busy: boolean;
  maxPlanSize?: MaxPlanSize;
  onApprove: (body: UpdateCardRequest) => void;
  onSplit: () => Promise<boolean>;
  onGrantException: (planRunId: string, grantedBy: string) => Promise<boolean>;
  onWithdrawException: () => Promise<boolean>;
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
          after={selected === "plan" && (card.planApproval === "pending" || run.status === "blocked")
            ? (text) => (
              <>
                <SplitOffer plan={text} busy={busy} maxPlanSize={maxPlanSize} onSplit={onSplit} />
                <SizeExceptionOffer
                  card={card}
                  plan={text}
                  source={source}
                  busy={busy}
                  maxPlanSize={maxPlanSize}
                  onGrant={onGrantException}
                  onWithdraw={onWithdrawException}
                />
              </>
            )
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

/** A too-large Plan Card offers its suggested split as one click: each bullet becomes an Intake card. */
function SplitOffer({ plan, busy, maxPlanSize, onSplit }: {
  plan: string;
  busy: boolean;
  maxPlanSize?: MaxPlanSize;
  onSplit: () => Promise<boolean>;
}) {
  const [done, setDone] = useState(false);
  if (!planSizeBlocked(parsePlanSize(plan), maxPlanSize)) return null;
  const children = parseSuggestedSplit(plan);
  if (children.length === 0) {
    return <p className="hint">This plan is too large and has no suggested split. Generate the plan again.</p>;
  }
  return (
    <fieldset className="stack tight">
      <legend>Suggested split</legend>
      <ul className="paths">
        {children.map((child) => (
          <li key={child.title}>{child.title} (Size {child.size})</li>
        ))}
      </ul>
      {done ? (
        <p className="hint">Split done. The new cards are in Intake.</p>
      ) : (
        <button
          type="button"
          className="primary"
          disabled={busy}
          onClick={() => void onSplit().then((ok) => { if (ok) setDone(true); })}
        >
          Split into {children.length} cards
        </button>
      )}
    </fieldset>
  );
}

/**
 * A separate, confirmed action that lets one oversized plan revision through the size gate. It does not
 * approve the plan: approval, protected paths, verification and review still apply.
 */
function SizeExceptionOffer({ card, plan, source, busy, maxPlanSize, onGrant, onWithdraw }: {
  card: Card;
  plan: string;
  source: string;
  busy: boolean;
  maxPlanSize?: MaxPlanSize;
  onGrant: (planRunId: string, grantedBy: string) => Promise<boolean>;
  onWithdraw: () => Promise<boolean>;
}) {
  const [confirming, setConfirming] = useState(false);
  const [name, setName] = useState("");
  if (!planSizeBlocked(parsePlanSize(plan), maxPlanSize)) return null;
  const granted = sizeExceptionView(card, source) === "granted" ? card.sizeException : null;
  if (granted) {
    return (
      <fieldset className="stack tight">
        <legend>Size exception</legend>
        <p className="hint">
          Allowed by {granted.grantedBy} on {new Date(granted.grantedAt).toLocaleString()}. It covers only this plan.
          Editing the card or generating a new plan clears it.
        </p>
        <button type="button" disabled={busy} onClick={() => void onWithdraw()}>Withdraw size exception</button>
      </fieldset>
    );
  }
  const grantedBy = validGrantName(name);
  return (
    <fieldset className="stack tight">
      <legend>Size exception</legend>
      {confirming ? (
        <>
          <p className="hint">
            This plan is over the size cap. Allowing it lifts only the size gate for this plan. You still approve the
            plan, and protected paths, verification and independent review still apply.
          </p>
          <label>
            Your name
            <input value={name} maxLength={120} onChange={(event) => setName(event.target.value)} />
          </label>
          <div className="split">
            <button
              type="button"
              className="primary"
              disabled={busy || !grantedBy}
              onClick={() => void onGrant(source, grantedBy ?? "").then((ok) => { if (ok) setConfirming(false); })}
            >
              Confirm size exception
            </button>
            <button type="button" className="ghost" disabled={busy} onClick={() => setConfirming(false)}>Cancel</button>
          </div>
        </>
      ) : (
        <button type="button" disabled={busy} onClick={() => setConfirming(true)}>Allow oversized plan…</button>
      )}
    </fieldset>
  );
}

function ArtifactText({ source, name, busy, onApprove, before, after }: {
  source: string;
  name: ArtifactName;
  busy: boolean;
  onApprove?: () => void;
  before?: ReactNode;
  after?: (text: string) => ReactNode;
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
      {after ? after(text) : null}
    </>
  );
}
