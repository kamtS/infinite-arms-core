import type { DragEvent } from "react";
import type { Card, ColumnId } from "@infinite-arms/shared";
import { cardMeta, phaseLabel, planPill, showBlocked, showFail } from "./copy";
import { summarizeCardBody } from "./summary";

export function KanbanCard({
  card,
  clientView,
  columnLabels,
  dragging,
  onOpen,
  onMove,
  onDragId
}: {
  card: Card;
  clientView: boolean;
  columnLabels: Record<ColumnId, string>;
  dragging: boolean;
  onOpen: (card: Card) => void;
  onMove: (card: Card, column: ColumnId) => void;
  onDragId: (cardId: string | null) => void;
}) {
  const phase = phaseLabel(card.latestRunStatus);
  const plan = planPill(card);
  const summary = clientView ? summarizeCardBody(card.body) : "";

  return (
    <article
      className={dragging ? "card dragging" : "card"}
      draggable
      onDragStart={(event) => onDragStart(event, card.id, onDragId)}
      onDragEnd={() => onDragId(null)}
    >
      <button type="button" className="card-open" onClick={() => onOpen(card)}>
        <span className="card-title">{card.title}</span>
        <span className="card-meta">{cardMeta(card)}</span>
        {summary ? <span className="card-summary">{summary}</span> : null}
        {phase || plan || showBlocked(card) || showFail(card) ? (
          <span className="pills">
            {phase ? <span className="pill pill-phase">{phase}</span> : null}
            {plan ? <span className="pill">{plan}</span> : null}
            {showBlocked(card) ? <span className="pill pill-blocked">Blocked</span> : null}
            {showFail(card) ? <span className="pill pill-fail">Fail</span> : null}
          </span>
        ) : null}
      </button>
      <label className="move">
        Move
        <select
          aria-label={`Move ${card.title}`}
          value={card.column}
          onChange={(event) => onMove(card, event.target.value as ColumnId)}
        >
          {(Object.keys(columnLabels) as ColumnId[]).map((id) => (
            <option key={id} value={id}>
              {columnLabels[id]}
            </option>
          ))}
        </select>
      </label>
    </article>
  );
}

function onDragStart(event: DragEvent<HTMLElement>, cardId: string, onDragId: (cardId: string | null) => void) {
  const target = event.target as HTMLElement;
  if (target.closest("select, option")) {
    event.preventDefault();
    return;
  }
  event.dataTransfer.setData("text/plain", cardId);
  event.dataTransfer.effectAllowed = "move";
  onDragId(cardId);
}
