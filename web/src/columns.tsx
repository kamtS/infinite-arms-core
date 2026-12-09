import { useState } from "react";
import { COLUMN_IDS } from "@infinite-arms/shared";
import type { Card, ColumnId } from "@infinite-arms/shared";
import { KanbanCard } from "./card";
import { columnHint, columnLabel } from "./copy";

export function Columns({
  cards,
  clientView,
  currentColumn,
  errors,
  onOpen,
  onMove
}: {
  cards: Card[];
  clientView: boolean;
  currentColumn: ColumnId | null;
  errors: Partial<Record<ColumnId, string>>;
  onOpen: (card: Card) => void;
  onMove: (card: Card, column: ColumnId) => void;
}) {
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [over, setOver] = useState<ColumnId | null>(null);
  const labels = Object.fromEntries(COLUMN_IDS.map((id) => [id, columnLabel(id, clientView)])) as Record<
    ColumnId,
    string
  >;

  return (
    <div
      className="board"
      onDragEnd={() => {
        setDraggingId(null);
        setOver(null);
      }}
    >
      {COLUMN_IDS.map((id) => {
        const columnCards = cards.filter((card) => card.column === id);
        const error = errors[id] ?? null;
        return (
          <section
            key={id}
            className={[
              "column",
              over === id ? "over" : "",
              currentColumn === id ? "current" : ""
            ]
              .filter(Boolean)
              .join(" ")}
            aria-labelledby={`column-${id}`}
            onDragOver={(event) => {
              event.preventDefault();
              event.dataTransfer.dropEffect = "move";
              setOver(id);
            }}
            onDragLeave={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                setOver((value) => (value === id ? null : value));
              }
            }}
            onDrop={(event) => {
              event.preventDefault();
              const cardId = event.dataTransfer.getData("text/plain") || draggingId;
              setOver(null);
              setDraggingId(null);
              const card = cards.find((item) => item.id === cardId);
              if (card) onMove(card, id);
            }}
          >
            <header className="column-head">
              <div className="column-name">
                <h2 id={`column-${id}`}>{labels[id]}</h2>
                <span className="count">{columnCards.length}</span>
              </div>
              {clientView ? null : <p className="hint">{columnHint(id)}</p>}
            </header>
            <div className="column-cards">
              {columnCards.length === 0 ? <p className="empty">Nothing here</p> : null}
              {columnCards.map((card) => (
                <KanbanCard
                  key={card.id}
                  card={card}
                  clientView={clientView}
                  columnLabels={labels}
                  dragging={draggingId === card.id}
                  onOpen={onOpen}
                  onMove={onMove}
                  onDragId={setDraggingId}
                />
              ))}
            </div>
            {error ? (
              <p className="column-error" role="alert">
                {error}
              </p>
            ) : null}
          </section>
        );
      })}
    </div>
  );
}
