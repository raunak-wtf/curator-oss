import { getModelTokensPerMinuteLimit } from "../feature-flags";

export type TokenPacerHandle = { at: number; tokens: number };

export type TokenPacer = {
  /** Count tokens sent now. The handle lets a later provider count replace the estimate. */
  record(tokens: number): TokenPacerHandle;
  update(handle: TokenPacerHandle, tokens: number): void;
  /** Milliseconds until the sliding-window total plus `tokens` fits under the limit. */
  delayFor(tokens: number): number;
  /** Sleeps for delayFor(tokens) and returns the waited milliseconds. */
  pace(tokens: number, onWait?: (ms: number) => void | Promise<void>): Promise<number>;
};

export type TokenPacerOptions = {
  limit: number;
  windowMs?: number;
  maxWaitMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function tokenCount(tokens: number) {
  return Number.isFinite(tokens) && tokens > 0 ? Math.trunc(tokens) : 0;
}

export function createTokenPacer({
  limit,
  windowMs = 60_000,
  maxWaitMs = 45_000,
  now = Date.now,
  sleep = defaultSleep,
}: TokenPacerOptions): TokenPacer {
  const entries: TokenPacerHandle[] = [];

  const prune = (at: number) => {
    while (entries.length && entries[0].at + windowMs <= at) entries.shift();
  };

  const delayFor = (tokens: number) => {
    if (limit <= 0) return 0;
    const at = now();
    prune(at);
    const needed = tokenCount(tokens);
    let total = entries.reduce((sum, entry) => sum + entry.tokens, 0);
    if (total + needed <= limit) return 0;
    // Wait for the oldest entries to leave the window until the request fits.
    // A request larger than the limit waits for an empty window.
    let waitUntil = at;
    for (const entry of entries) {
      total -= entry.tokens;
      waitUntil = entry.at + windowMs;
      if (total + needed <= limit) break;
    }
    return Math.min(maxWaitMs, Math.max(0, waitUntil - at));
  };

  return {
    record(tokens) {
      const handle = { at: now(), tokens: tokenCount(tokens) };
      if (limit > 0) {
        prune(handle.at);
        entries.push(handle);
      }
      return handle;
    },
    update(handle, tokens) {
      handle.tokens = tokenCount(tokens);
    },
    delayFor,
    async pace(tokens, onWait) {
      const waitMs = delayFor(tokens);
      if (waitMs <= 0) return 0;
      await onWait?.(waitMs);
      await sleep(waitMs);
      return waitMs;
    },
  };
}

let shared: TokenPacer | null = null;

/** One pacer per worker process: the provider limit applies per API key, so concurrent runs share it. */
export function sharedTokenPacer(): TokenPacer {
  shared ??= createTokenPacer({ limit: getModelTokensPerMinuteLimit() });
  return shared;
}
