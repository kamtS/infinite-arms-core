import { useEffect, useRef, useState } from "react";
import { openEventSource } from "./api";
import type { SseMessage } from "./api";

export function Terminal({ runId, onDone }: { runId: string; onDone?: () => void }) {
  const [output, setOutput] = useState("");
  const preRef = useRef<HTMLPreElement>(null);
  const stickRef = useRef(true);
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;

  useEffect(() => {
    stickRef.current = true;
    setOutput("");
    // Keep the browser's replay buffer bounded even on verbose builds.
    const append = (line: string) => setOutput((previous) => {
      const next = previous ? `${previous}\n${line}` : line;
      return next.length > 256_000 ? `[Earlier output omitted]\n${next.slice(-255_950)}` : next;
    });
    const handle = openEventSource(`/api/runs/${encodeURIComponent(runId)}/events`, {
      onEvent: (message) => {
        const line = formatStreamLine(message);
        if (line) append(line);
        if (message.event === "done") onDoneRef.current?.();
      },
      onError: (error) => {
        const sentence = error instanceof Error ? error.message : "The live stream dropped.";
        append(sentence);
      }
    });
    return () => handle.close();
  }, [runId]);

  useEffect(() => {
    const el = preRef.current;
    if (!el || !stickRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [output]);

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
      {output || "Waiting for output…"}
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
