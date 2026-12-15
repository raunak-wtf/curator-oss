import { afterEach, describe, expect, it, vi } from "vitest";
import {
  bufferedCompletion,
  extractStreamingActivityLabel,
  isRetryableModelError,
  ModelStreamTimeoutError,
  streamModelTurnWithRetry,
  type StreamChunkLike,
} from "./model-stream";

it("recovers an empty stream with one buffered retry preserving function calls and usage", async () => {
  const modes: boolean[] = [];
  const result = await streamModelTurnWithRetry({
    maxAttempts: 2,
    createStream: async (_, __, previousEmpty) => {
      modes.push(previousEmpty);
      if (!previousEmpty) return chunksFromArray([{ choices: [{ delta: {}, finish_reason: "stop" }] }]);
      return bufferedCompletion({
        choices: [{ finish_reason: "tool_calls", message: { content: null,
          tool_calls: ["a", "b"].map(id => ({ id, type: "function", function: { name: "read_file", arguments: "{}" } })),
        } }],
        usage: { prompt_tokens: 123, completion_tokens: 14 },
      });
    },
  });
  expect(modes).toEqual([false, true]);
  expect(result.calls.map(c => c.id)).toEqual(["a", "b"]);
  expect(result.usage?.completionTokens).toBe(14);
});

async function* chunksFromArray(items: StreamChunkLike[], delayMs = 0): AsyncIterable<StreamChunkLike> {
  for (const item of items) {
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
    yield item;
  }
}

describe("stream deadlines and recovery", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("keeps a healthy reasoning stream alive past connection and base turn limits", async () => {
    vi.useFakeTimers();
    const aborted = vi.fn();
    const report = vi.fn();
    const result = streamModelTurnWithRetry({
      maxAttempts: 1,
      turnTimeoutMs: 90_000,
      extendedTurnTimeoutMs: 180_000,
      onDiagnostic: report,
      createStream: async (signal) => {
        signal.addEventListener("abort", aborted);
        return chunksFromArray([
          ...Array.from({ length: 5 }, () => ({ choices: [{ delta: { reasoning_content: "private" } }] })),
          { choices: [{ delta: { content: "finished" }, finish_reason: "stop" }] },
          { usage: { completion_tokens: 123 } },
        ], 20_000);
      },
    });
    await vi.advanceTimersByTimeAsync(150_000);
    expect((await result).content).toBe("finished");
    expect(aborted).not.toHaveBeenCalled();
    expect(report).toHaveBeenCalledWith(expect.objectContaining({
      outcome: "completed", firstChunkMs: 20_000, durationMs: 140_000, reasoningChunks: 5,
      usage: expect.objectContaining({ completionTokens: 123 }),
    }));
    expect(JSON.stringify(report.mock.calls)).not.toContain("private");
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["connection", "read"])("enforces a shared deadline even if a %s ignores abort", async (phase) => {
    vi.useFakeTimers();
    const createStream = vi.fn(async () => phase === "connection"
      ? new Promise<AsyncIterable<StreamChunkLike>>(() => {})
      : chunksFromArray([{ choices: [{ delta: { reasoning: "thinking" } }] }], 40_000));
    const result = streamModelTurnWithRetry({ createStream, deadlineMs: Date.now() + 10_000 });
    const check = expect(result).rejects.toMatchObject({ kind: "turn_timeout" });
    await vi.advanceTimersByTimeAsync(10_000);
    await check;
    expect(createStream).toHaveBeenCalledTimes(1);
  });

  it("requests reduced reasoning on retry after a reasoning-only response", async () => {
    vi.useFakeTimers();
    const flags: boolean[] = [];
    const result = streamModelTurnWithRetry({
      createStream: async (_, reduced) => {
        flags.push(reduced);
        return chunksFromArray([{ choices: [{ delta: reduced ? { content: "done" } : { reasoning: "thinking" }, finish_reason: "stop" }] }]);
      },
    });
    await vi.runAllTimersAsync();
    expect((await result).content).toBe("done");
    expect(flags).toEqual([false, true]);
  });

  it("keeps complete calls once and discards unfinished siblings on a disconnect", async () => {
    const createStream = vi.fn(async () => (async function* () {
      yield { choices: [{ delta: { tool_calls: [
        { index: 0, id: "keep", function: { name: "read_file", arguments: '{"path":"a"}' } },
        { index: 1, id: "drop", function: { name: "write_file", arguments: '{"path":' } },
        { index: 2, id: "empty", function: { name: "run_command" } },
      ] } }] };
      throw new Error("ECONNRESET");
    })());
    const result = await streamModelTurnWithRetry({ createStream });
    expect(createStream).toHaveBeenCalledTimes(1);
    expect(result.calls.map(call => call.id)).toEqual(["keep"]);
  });
});

describe("model-stream resilience & retries", () => {
  it("retries automatically when a stream stalls mid-flight and succeeds on the next attempt", async () => {
    let calls = 0;
    const statuses: string[] = [];
    const attempts: number[] = [];

    const result = await streamModelTurnWithRetry({
      maxAttempts: 3,
      firstChunkTimeoutMs: 60,
      chunkStallTimeoutMs: 40,
      baseBackoffMs: [10, 20],
      statusThrottleMs: 0,
      onStatus: (label) => {
        statuses.push(label);
      },
      onAttempt: (attempt) => {
        attempts.push(attempt);
      },
      createStream: async () => {
        calls += 1;
        if (calls === 1) {
          // Emit 1 chunk and then hang forever to simulate an upstream SSE stall
          return {
            [Symbol.asyncIterator]() {
              let sent = false;
              return {
                async next() {
                  if (!sent) {
                    sent = true;
                    return {
                      done: false,
                      value: {
                        choices: [{ delta: { tool_calls: [{ index: 0, id: "tc_1", function: { name: "write_file", arguments: '{"path":"package.json"' } }] } }],
                      },
                    };
                  }
                  return new Promise<IteratorResult<StreamChunkLike>>(() => {});
                },
              };
            },
          };
        }
        return chunksFromArray([
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "tc_2",
                      function: { name: "write_file", arguments: '{"path":"src/lib/db.ts","content":"ok"}' },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          },
        ]);
      },
    });

    expect(calls).toBe(2);
    expect(attempts).toEqual([1, 2]);
    expect(result.calls).toHaveLength(1);
    expect(result.calls[0]?.function.name).toBe("write_file");
    expect(statuses.some((s) => s.includes("Drafting package.json"))).toBe(true);
    expect(statuses.some((s) => s.includes("Model stream stalled — retrying (2/3)"))).toBe(true);
    expect(statuses.some((s) => s.includes("Drafting src/lib/db.ts"))).toBe(true);
  });

  it("captures provider-reported cached prompt tokens", async () => {
    const result = await streamModelTurnWithRetry({
      createStream: async () => chunksFromArray([
        { choices: [{ delta: { content: "Done" }, finish_reason: "stop" }] },
        {
          choices: [],
          usage: {
            prompt_tokens: 1_200,
            prompt_tokens_details: { cached_tokens: 900 },
            completion_tokens: 40,
            total_tokens: 1_240,
          },
        },
      ]),
    });

    expect(result.usage).toEqual({
      promptTokens: 1_200,
      cachedPromptTokens: 900,
      completionTokens: 40,
      totalTokens: 1_240,
    });
  });

  it("retries empty ghost streams and transient 502/503/429 errors, but does not retry 401 auth errors", async () => {
    expect(isRetryableModelError(Object.assign(new Error("Bad gateway"), { status: 502 }))).toBe(true);
    expect(isRetryableModelError(Object.assign(new Error("Cloudflare timeout"), { status: 524 }))).toBe(true);
    expect(isRetryableModelError(Object.assign(new Error("Rate limit"), { status: 429 }))).toBe(true);
    expect(isRetryableModelError(new TypeError("fetch failed"))).toBe(true);
    expect(isRetryableModelError(new ModelStreamTimeoutError("first_chunk_timeout", "slow"))).toBe(true);
    expect(isRetryableModelError(Object.assign(new Error("Unauthorized"), { status: 401 }))).toBe(false);

    let attempt = 0;
    const res = await streamModelTurnWithRetry({
      maxAttempts: 3,
      baseBackoffMs: [5, 10],
      createStream: async () => {
        attempt += 1;
        if (attempt === 1) {
          // Empty stream with no finish_reason (proxy drop)
          return chunksFromArray([]);
        }
        return chunksFromArray([
          { choices: [{ delta: { content: "All set!" }, finish_reason: "stop" }] },
        ]);
      },
    });

    expect(attempt).toBe(2);
    expect(res.content).toBe("All set!");
  });

  it("flags trailing truncated tool-call JSON when finish_reason is length while keeping earlier valid calls", async () => {
    const res = await streamModelTurnWithRetry({
      createStream: async () =>
        chunksFromArray([
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, id: "ok_1", function: { name: "write_file", arguments: '{"path":"a.ts","content":"1"}' } },
                    { index: 1, id: "cut_2", function: { name: "write_file", arguments: '{"path":"b.ts","content":"unterminated' } },
                  ],
                },
                finish_reason: "length",
              },
            ],
          },
        ]),
    });

    expect(res.calls).toHaveLength(2);
    expect(res.calls[0]?.truncatedJson).toBeUndefined();
    expect(res.calls[1]?.truncatedJson).toBe(true);
  });

  it("extracts readable live activity labels from streaming tool arguments", () => {
    expect(extractStreamingActivityLabel("write_file", '{"path":"src/lib/auth.ts","content":"...')).toBe(
      "Drafting src/lib/auth.ts",
    );
    expect(extractStreamingActivityLabel("run_command", '{"command":"npm install drizzle-orm pg"')).toBe(
      "Preparing command: npm install drizzle-orm pg",
    );
    expect(extractStreamingActivityLabel("neon_database", '{"action":"provision"}')).toBe(
      "Preparing Cloud Database (provision)",
    );
    const noop = vi.fn();
    expect(noop).not.toHaveBeenCalled();
  });
});
