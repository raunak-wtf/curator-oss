import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { followAgentRun, StreamDisconnected, type RunCursor } from "./agent-stream";

const done = { type: "done", messageId: "result", eventId: 4 };
const token = { type: "token", value: "Café", eventId: 2 };
const response = (...lines: unknown[]) => new Response(lines.map((line) => JSON.stringify(line)).join("\n"));

describe("workspace run delivery", () => {
  const get = vi.fn<typeof fetch>();
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", get.mockReset());
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function start(initialResponse?: Response, runId: string | null = "run") {
    const cursor: RunCursor = { runId, lastEventId: 0, assistantId: "draft" };
    const controller = new AbortController();
    const onEvent = vi.fn();
    const onRetry = vi.fn();
    const promise = followAgentRun({ cursor, projectId: "p", signal: controller.signal, onEvent, onRetry, initialResponse });
    return { promise, cursor, onEvent, onRetry, controller };
  }

  it("recovers truncated UTF-8, ignores duplicates, and stops at the terminal event", async () => {
    const bytes = new TextEncoder().encode(JSON.stringify(token) + "\n" + '{"type":"tok');
    const body = new ReadableStream({
      start(stream) {
        const split = bytes.indexOf(0xc3) + 1;
        stream.enqueue(bytes.slice(0, split));
        stream.enqueue(bytes.slice(split));
        stream.close();
      },
    });
    get.mockRejectedValueOnce(new TypeError("offline")).mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(response(token, done, { type: "error", message: "late" }));
    const result = start(new Response(body));
    await vi.runAllTimersAsync();
    await result.promise;
    expect(result.onEvent.mock.calls).toEqual([[token], [done]]);
    expect(get).toHaveBeenCalledTimes(3);
    for (const [url, init] of get.mock.calls) {
      expect(url).toBe("/api/projects/p/agent?runId=run&after=2");
      expect(init?.method ?? "GET").toBe("GET");
    }
  });

  it("bounds repeated EOF even when connections send heartbeats", async () => {
    get.mockImplementation(async () => response({ type: "heartbeat" }));
    const result = start(response(token));
    const rejected = expect(result.promise).rejects.toBeInstanceOf(StreamDisconnected);
    await vi.runAllTimersAsync();
    await rejected;
    expect(get).toHaveBeenCalledTimes(8);
    expect(result.cursor.lastEventId).toBe(2);
  });

  it("recovers a stalled reader but keeps the connection alive beyond its initial fetch deadline", async () => {
    let streamSignal: AbortSignal | null | undefined;
    get.mockImplementationOnce(async (_, init) => {
      streamSignal = init?.signal;
      return new Response(new ReadableStream({}));
    }).mockResolvedValueOnce(response(done));
    const result = start();
    await vi.advanceTimersByTimeAsync(25_000);
    expect(streamSignal?.aborted).toBe(false);
    expect(get).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(21_000);
    await result.promise;
    expect(result.onEvent.mock.calls).toEqual([[done]]);
  });

  it("does not retry access errors, a non-durable EOF or terminal agent errors", async () => {
    get.mockResolvedValueOnce(new Response(null, { status: 401 }));
    await expect(start().promise).rejects.toThrow(/sign in/i);
    await expect(start(response(token), null).promise).rejects.toBeInstanceOf(StreamDisconnected);
    const result = start(response({ type: "error", message: "cancelled" }));
    await result.promise;
    expect(result.onEvent).toHaveBeenCalledExactlyOnceWith({ type: "error", message: "cancelled" });
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("stops the pending retry when leaving the project", async () => {
    const result = start(response(token));
    const rejected = expect(result.promise).rejects.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(50);
    result.controller.abort();
    await vi.runAllTimersAsync();
    await rejected;
    expect(get).not.toHaveBeenCalled();
  });
});
