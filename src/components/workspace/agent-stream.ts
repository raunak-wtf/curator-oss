import type { AgentStreamEvent } from "@/lib/types";

export type RunCursor = {
  runId: string | null;
  assistantId: string;
  lastEventId: number;
};

export class StreamDisconnected extends Error {}

const MAX_RECONNECTS = 8;
// The durable route emits a heartbeat every 10 seconds, even while waiting for approval.
const IDLE_MS = 45_000;

function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const cancel = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", cancel);
      resolve();
    }, ms);
    signal.addEventListener("abort", cancel, { once: true });
  });
}

type StreamOptions = {
  projectId: string;
  cursor: RunCursor;
  initialResponse?: Response;
  signal: AbortSignal;
  onEvent: (event: AgentStreamEvent) => void;
  onRetry: (attempt: number) => void;
};

/** Only GETs are retried. A broken stream must never submit or charge a second time. */
export async function followAgentRun({ projectId, cursor, initialResponse, signal, onEvent, onRetry }: StreamOptions) {
  let response = initialResponse;
  let attempts = 0;
  let terminal = false;
  const dispatch = (line: string) => {
    if (!line.trim() || terminal) return;
    const event = JSON.parse(line) as AgentStreamEvent;
    if (event.runId && event.runId !== cursor.runId) throw new StreamDisconnected("Refresh to check the active build.");
    if (typeof event.eventId === "number") {
      if (event.eventId <= cursor.lastEventId) return;
      cursor.lastEventId = event.eventId;
      attempts = 0;
    }
    terminal = event.type === "done" || event.type === "error";
    onEvent(event);
  };
  while (!terminal) {
    signal.throwIfAborted();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const cancelReader = () => { void reader?.cancel().catch(() => {}); };
    let idle: ReturnType<typeof setTimeout> | undefined;
    try {
      if (!response && cursor.runId) {
        const query = new URLSearchParams({ runId: cursor.runId, after: String(cursor.lastEventId) });
        const connection = new AbortController();
        idle = setTimeout(() => connection.abort(), 20_000);
        response = await fetch(`/api/projects/${projectId}/agent?${query}`, {
          cache: "no-store",
          signal: AbortSignal.any([signal, connection.signal]),
        });
        clearTimeout(idle);
      }
      if (response && response.status >= 400 && response.status < 500 && ![408, 429].includes(response.status)) {
        throw new StreamDisconnected(response.status === 401 || response.status === 403
          ? "Sign in again and refresh to check the build."
          : "This run is unavailable. Refresh to load the latest project state.");
      }
      if (!response?.ok || !response.body) throw new Error("Stream unavailable");
      reader = response.body.getReader();
      signal.addEventListener("abort", cancelReader, { once: true });
      const decoder = new TextDecoder();
      let buffer = "";
      while (!terminal) {
        if (cursor.runId) idle = setTimeout(cancelReader, IDLE_MS);
        const { value, done } = await reader.read();
        clearTimeout(idle);
        signal.throwIfAborted();
        buffer += decoder.decode(value, { stream: !done });
        const lines = buffer.split("\n");
        buffer = done ? "" : lines.pop() ?? "";
        for (const line of lines) dispatch(line);
        if (done) break;
      }
    } catch (error) {
      if (terminal || signal.aborted || error instanceof StreamDisconnected) throw error;
    } finally {
      clearTimeout(idle);
      signal.removeEventListener("abort", cancelReader);
      cancelReader();
      response = undefined;
    }
    if (terminal) return;
    if (!cursor.runId || attempts >= MAX_RECONNECTS) {
      throw new StreamDisconnected("Live updates paused. Check the build before sending another request.");
    }
    onRetry(++attempts);
    await pause(Math.min(4_000, attempts * 750), signal);
  }
}
