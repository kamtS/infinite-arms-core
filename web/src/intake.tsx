import { useRef, useState } from "react";
import type { FormEvent } from "react";
import { CARD_KINDS, PRIORITIES } from "@infinite-arms/shared";
import type { BoardWithCounts, Card, CardKind, Priority } from "@infinite-arms/shared";
import { api, errorMessage, newIdempotencyKey } from "./api";
import { kindLabel, priorityLabel } from "./copy";
import { Banner, Dialog } from "./dialog";

export function IntakeDrawer({
  kind,
  clientView,
  demo,
  productSlug,
  boardId,
  boards,
  onClose,
  onSaved
}: {
  kind: CardKind;
  clientView: boolean;
  demo: boolean;
  productSlug: string;
  boardId: string;
  boards: BoardWithCounts[];
  onClose: () => void;
  onSaved: (card: Card) => void;
}) {
  const [title, setTitle] = useState("");
  const [first, setFirst] = useState("");
  const [second, setSecond] = useState("");
  const [third, setThird] = useState("");
  const [priority, setPriority] = useState<Priority>("none");
  const [homeBoard, setHomeBoard] = useState(boardId);
  const [publish, setPublish] = useState(!demo);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const draftId = useRef<string | null>(null);
  const createKey = useRef(newIdempotencyKey());

  const fields = fieldsFor(kind);
  const canSubmit = title.trim().length > 0 && first.trim().length > 0 && !busy;
  void clientView;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    try {
      let saved: Card;
      if (draftId.current) {
        saved = await api.updateCard(draftId.current, {
          title: title.trim(),
          body: composeBody(kind, first, second, third),
          priority,
          boardId: homeBoard,
          kind
        });
      } else {
        saved = await api.createCard(
          productSlug,
          {
            boardId: homeBoard,
            kind,
            priority,
            title: title.trim(),
            body: composeBody(kind, first, second, third)
          },
          createKey.current
        );
        draftId.current = saved.id;
      }
      onSaved(saved);
      if (publish && !demo) {
        saved = await api.publishCard(saved.id);
        onSaved(saved);
      }
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      className="drawer"
      title={fields.title}
      subtitle="The Lobby — plain-English requests become a Plan Card before any code is touched."
      busy={busy}
      onClose={onClose}
    >
      <form className="stack" onSubmit={(event) => void submit(event)}>
        <Banner message={error} />
        {clientView ? null : (
          <label className="field">
            Kind
            <select value={kind} disabled>
              {CARD_KINDS.map((item) => (
                <option key={item} value={item}>
                  {kindLabel(item)}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="field">
          Title
          <input value={title} onChange={(event) => setTitle(event.target.value)} autoFocus required />
        </label>
        <label className="field">
          {fields.first}
          <textarea value={first} onChange={(event) => setFirst(event.target.value)} rows={4} required />
        </label>
        <label className="field">
          {fields.second}
          <textarea value={second} onChange={(event) => setSecond(event.target.value)} rows={3} />
        </label>
        {fields.third ? (
          <label className="field">
            {fields.third}
            <textarea value={third} onChange={(event) => setThird(event.target.value)} rows={3} />
          </label>
        ) : null}
        <div className="split">
          <label className="field">
            Priority
            <select value={priority} onChange={(event) => setPriority(event.target.value as Priority)}>
              {PRIORITIES.map((item) => (
                <option key={item} value={item}>
                  {priorityLabel(item)}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            Board
            <select value={homeBoard} onChange={(event) => setHomeBoard(event.target.value)}>
              {boards.map((board) => (
                <option key={board.id} value={board.id}>
                  {board.name}
                </option>
              ))}
            </select>
          </label>
        </div>
        <label className="check">
          <input
            type="checkbox"
            checked={publish && !demo}
            disabled={demo}
            onChange={(event) => setPublish(event.target.checked)}
          />
          Also open a GitHub issue
        </label>
        {demo ? <p className="hint">Demo mode keeps this on this Mac.</p> : null}
        <button type="submit" className="primary" disabled={!canSubmit}>
          {busy ? "Saving…" : "Save card"}
        </button>
      </form>
    </Dialog>
  );
}

function fieldsFor(kind: CardKind): { title: string; first: string; second: string; third: string | null } {
  if (kind === "bug") {
    return { title: "Report a bug", first: "What happened", second: "Expected", third: "Steps" };
  }
  if (kind === "feature") {
    return { title: "Request a feature", first: "Problem", second: "Benefit", third: null };
  }
  return { title: "Add a chore", first: "What to change", second: "Done when", third: null };
}

function composeBody(kind: CardKind, first: string, second: string, third: string): string {
  const fields = fieldsFor(kind);
  return [section(fields.first, first), section(fields.second, second), fields.third ? section(fields.third, third) : ""]
    .filter((part) => part.length > 0)
    .join("\n\n");
}

function section(heading: string, text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  return `## ${heading}\n\n${trimmed}`;
}
