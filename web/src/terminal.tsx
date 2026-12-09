import { useEffect, useRef, useState } from "react";
import { openEventSource } from "./api";
import type { SseMessage } from "./api";

export function Terminal({ runId, onDone }: { runId: string; onDone?: () => void }) {
  const [lines, setLines] = useState<string[]>([]);
  const preRef = useRef<HTMLPreElement>(null);
  const stickRef = useRef(true);
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;

  useEffect(() => {
    stickRef.current = true;
    setLines([]);
    const handle = openEventSource(`/api/runs/${encodeURIComponent(runId)}/events`, {
      onEvent: (message) => {
        const line = formatStreamLine(message);
        if (line) {
          setLines((current) => [...current, line]);
        }
        if (message.event === "done") onDoneRef.current?.();
      },
      onError: (error) => {
        const sentence = error instanceof Error ? error.message : "The live stream dropped.";
        setLines((current) => [...current, sentence]);
      }
    });
    return () => handle.close();
  }, [runId]);

  useEffect(() => {
    const el = preRef.current;
    if (!el || !stickRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [lines]);

  return (
    <pre
      ref={preRef}
      className="terminal"
      aria-label="Live terminal"
      onScroll={(event) => {
        const el = event.currentTarget;
        const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
        stickRef.current = distance < 28;
      }}
    >
      {lines.length === 0 ? "Waiting for output…" : lines.join("\n")}
    </pre>
  );
}

function formatStreamLine(message: SseMessage): string | null {
  const payload = parsePayload(message.data);
  if (message.event === "phase") {
    const status = typeof payload?.status === "string" ? payload.status : message.data || "working";
    return `— ${status} —`;
  }
  if (message.event === "log") {
    if (typeof payload?.text === "string") return payload.text.replace(/\s+$/g, "");
    return message.data;
  }
  if (message.event === "done") {
    const status = typeof payload?.status === "string" ? payload.status : "done";
    return `— ${status} —`;
  }
  return null;
}

function parsePayload(data: string): { status?: string; text?: string } | null {
  if (!data) return null;
  try {
    const parsed: unknown = JSON.parse(data);
    if (typeof parsed === "object" && parsed !== null) return parsed as { status?: string; text?: string };
  } catch {
    return null;
  }
  return null;
}
