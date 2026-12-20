export type AccumulatedToolCall = {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
  /** True when the model stream stopped mid-JSON (e.g. finish_reason === "length"). */
  truncatedJson?: boolean;
};

export type StreamUsage = {
  promptTokens: number;
  cachedPromptTokens: number;
  completionTokens: number;
  totalTokens: number;
};

export type StreamTurnResult = {
  content: string;
  calls: AccumulatedToolCall[];
  finishReason: string | null;
  chunkCount: number;
  usage: StreamUsage | null;
};

export type StreamChunkLike = {
  usage?: {
    prompt_tokens?: number | null;
    prompt_tokens_details?: { cached_tokens?: number | null } | null;
    completion_tokens?: number | null;
    total_tokens?: number | null;
  } | null;
  choices?: Array<{
    finish_reason?: string | null;
    delta?: {
      role?: string;
      content?: string | null;
      reasoning?: string | null;
      reasoning_content?: string | null;
      tool_calls?: Array<{
        index: number;
        id?: string;
        function?: {
          name?: string;
          arguments?: string;
        };
      }>;
    };
  }>;
};

/** Normalize a buffered retry without joining it to any prior streamed output. */
export async function* bufferedCompletion(response: {
  usage?: StreamChunkLike["usage"];
  choices: Array<{ finish_reason: string; message: {
    content: string | null;
    tool_calls?: Array<{ id: string; type: string; function?: { name: string; arguments: string } }>;
  } }>;
}): AsyncIterable<StreamChunkLike> {
  const choice = response.choices[0];
  if (!choice) return;
  yield {
    usage: response.usage,
    choices: [{ finish_reason: choice.finish_reason, delta: {
      content: choice.message.content,
      tool_calls: choice.message.tool_calls?.flatMap((call, index) =>
        call.type === "function" && call.function ? [{ index, id: call.id, function: call.function }] : []),
    } }],
  };
}

export class ModelStreamTimeoutError extends Error {
  readonly kind: "first_chunk_timeout" | "chunk_stall_timeout" | "turn_timeout" | "empty_stream";

  constructor(
    kind: "first_chunk_timeout" | "chunk_stall_timeout" | "turn_timeout" | "empty_stream",
    message: string,
  ) {
    super(message);
    this.name = "ModelStreamTimeoutError";
    this.kind = kind;
  }
}

const RETRYABLE_HTTP_STATUSES = new Set([
  408, // Request Timeout
  409, // Conflict / transient lock
  425, // Too Early
  429, // Rate Limited
  500, // Internal Server Error
  502, // Bad Gateway
  503, // Service Unavailable
  504, // Gateway Timeout
  520, // Cloudflare Unknown Error
  521, // Cloudflare Web Server Down
  522, // Cloudflare Connection Timed Out
  523, // Cloudflare Origin Unreachable
  524, // Cloudflare A Timeout Occurred
  529, // Provider Overloaded
]);

export function isRetryableModelError(error: unknown): boolean {
  if (error instanceof ModelStreamTimeoutError) return true;
  if (!error || typeof error !== "object") return false;
  if (error instanceof Error && error.name === "AbortError") return false;

  const status = "status" in error && typeof error.status === "number" ? error.status : undefined;
  if (status !== undefined) {
    return RETRYABLE_HTTP_STATUSES.has(status);
  }

  const message = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  const cause =
    "cause" in error && error.cause instanceof Error
      ? `${error.cause.name} ${error.cause.message}`
      : "";
  const combined = `${message} ${cause}`;

  return /fetch failed|network|econnreset|etimedout|epipe|eai_again|enotfound|und_err_socket|socket hang up|premature close|other side closed|terminated|timeout|timed out|bodytimeouterror|headerstimeouterror|overloaded|rate limit|too many requests|502|503|504|522|524|unexpected end of json/i.test(
    combined,
  );
}

/** Numeric HTTP status carried by a provider SDK error, or null. */
export function providerStatus(error: unknown): number | null {
  if (!error || typeof error !== "object" || !("status" in error)) return null;
  return typeof error.status === "number" && Number.isFinite(error.status) ? error.status : null;
}

/** 429 and retryable 5xx responses come from the provider gateway, usually a per-minute limit. */
function isProviderStatusError(error: unknown): boolean {
  const status = providerStatus(error);
  return status !== null && (status === 429 || (status >= 500 && RETRYABLE_HTTP_STATUSES.has(status)));
}

/** Removes bearer tokens and API-key-shaped strings so provider errors can be logged. */
export function redactSecrets(text: string): string {
  return text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(/\b(sk|rk|pk)-[A-Za-z0-9_-]{6,}/g, "$1-[redacted]");
}

/** Provider error text for logs: message plus the parsed response body, redacted and capped at 500 characters. */
export function providerErrorText(error: unknown): string {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  let body = "";
  if (error && typeof error === "object" && "error" in error && error.error !== undefined && error.error !== null) {
    try {
      body = typeof error.error === "string" ? error.error : JSON.stringify(error.error);
    } catch {
      body = "";
    }
  }
  const combined = body && !message.includes(body) ? `${message} ${body}`.trim() : message;
  return redactSecrets(combined).slice(0, 500);
}

function providerRequestId(error: unknown): string | undefined {
  if (!error || typeof error !== "object" || !("requestID" in error)) return undefined;
  return typeof error.requestID === "string" && error.requestID ? error.requestID : undefined;
}

function retryAfterMsFromError(error: unknown): number | null {
  if (!error || typeof error !== "object" || !("headers" in error) || !error.headers) return null;
  const headers = error.headers as { get?: (name: string) => string | null } | Record<string, unknown>;
  const raw =
    typeof headers.get === "function"
      ? headers.get("retry-after")
      : typeof (headers as Record<string, unknown>)["retry-after"] === "string"
        ? String((headers as Record<string, unknown>)["retry-after"])
        : null;
  if (!raw) return null;
  const seconds = Number.parseFloat(raw);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(Math.ceil(seconds * 1_000), 60_000);
  }
  return null;
}

function isCompleteJsonObject(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return false;
  }
}

function isRecoverableCall(call: { name: string; arguments: string }): boolean {
  return !!call.name.trim() && call.arguments.trimStart().startsWith("{") && isCompleteJsonObject(call.arguments);
}

/** Extracts a friendly live status label from partially streamed tool-call JSON arguments. */
export function extractStreamingActivityLabel(toolName: string, partialArgs: string): string | null {
  if (!toolName) return null;

  const pathMatch = partialArgs.match(/"path"\s*:\s*"([^"\\]{1,140})"/);
  if (toolName === "write_file") {
    return pathMatch ? `Drafting ${pathMatch[1]}` : "Drafting project file";
  }
  if (toolName === "edit_file") {
    return pathMatch ? `Preparing edit to ${pathMatch[1]}` : "Preparing file edit";
  }
  if (toolName === "read_file") {
    return pathMatch ? `Reading ${pathMatch[1]}` : null;
  }
  if (toolName === "run_command") {
    const cmdMatch = partialArgs.match(/"command"\s*:\s*"([^"\\]{1,80})"/);
    return cmdMatch ? `Preparing command: ${cmdMatch[1].slice(0, 56)}` : "Preparing terminal command";
  }
  if (toolName === "neon_database") {
    const actionMatch = partialArgs.match(/"action"\s*:\s*"([^"\\]{1,40})"/);
    return actionMatch ? `Preparing Cloud Database (${actionMatch[1]})` : "Preparing Cloud Database";
  }
  if (toolName === "cloud_storage") {
    const actionMatch = partialArgs.match(/"action"\s*:\s*"([^"\\]{1,40})"/);
    return actionMatch ? `Preparing Cloud Storage (${actionMatch[1]})` : "Preparing Cloud Storage";
  }
  if (toolName === "resend_email") {
    return "Preparing Cloud Email action";
  }
  return null;
}

// Each operation owns its timer. A completed connection must never abort a later read.
async function waitForStream<T>(
  operation: () => Promise<T>,
  controller: AbortController,
  deadline: number,
  limitMs: number,
  kind: "first_chunk_timeout" | "chunk_stall_timeout",
): Promise<T> {
  const remaining = deadline - Date.now();
  const timeout = () => {
    const error = remaining <= limitMs
      ? new ModelStreamTimeoutError("turn_timeout", "Model response exceeded the turn time limit.")
      : new ModelStreamTimeoutError(kind, kind === "first_chunk_timeout"
        ? "Model took too long to start responding."
        : "Model stream stalled without new tokens.");
    controller.abort(error);
    return error;
  };
  if (remaining <= 0) throw timeout();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(timeout()), Math.min(limitMs, remaining));
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export type StreamDiagnostics = {
  attempt: number;
  durationMs: number;
  firstChunkMs: number | null;
  chunkCount: number;
  reasoningChunks: number;
  outcome: "completed" | "recovered" | "failed";
  reason: string;
  usage: StreamUsage | null;
  status: number | null;
  /** Sanitized provider error text on failed attempts. */
  error?: string;
  requestId?: string;
};

export type StreamTurnOptions = {
  createStream: (signal: AbortSignal, reduceReasoning: boolean, previousEmpty: boolean) => Promise<AsyncIterable<StreamChunkLike>>;
  onDiagnostic?: (data: StreamDiagnostics) => void;
  deadlineMs?: number;
  extendedTurnTimeoutMs?: number;
  onStatus?: (label: string) => void | Promise<void>;
  onAttempt?: (attempt: number) => void | Promise<void>;
  maxAttempts?: number;
  firstChunkTimeoutMs?: number;
  minimumRetryWindowMs?: number;
  chunkStallTimeoutMs?: number;
  turnTimeoutMs?: number;
  baseBackoffMs?: readonly number[];
  /** Waits after provider 429/5xx responses. Long enough in total to outlast a one-minute limit window. */
  providerBackoffMs?: readonly number[];
  maxProviderAttempts?: number;
  /** Extend the deadline by each provider wait so waiting does not consume the turn window. */
  creditProviderWaits?: boolean;
  /** Most wait this call may add to its deadline in total, so it matches the caller's remaining credit. */
  providerWaitCreditMs?: number;
  /** Receives the credited part of each provider wait. */
  onProviderWait?: (ms: number) => void | Promise<void>;
  statusThrottleMs?: number;
};

const DEFAULT_BACKOFF_MS = [800, 2_000] as const;
const DEFAULT_PROVIDER_BACKOFF_MS = [5_000, 20_000, 40_000] as const;

export async function streamModelTurnWithRetry(options: StreamTurnOptions): Promise<StreamTurnResult> {
  const maxAttempts = options.maxAttempts ?? 3;
  const maxProviderAttempts = Math.max(maxAttempts, options.maxProviderAttempts ?? 4);
  const firstChunkTimeoutMs = options.firstChunkTimeoutMs ?? 35_000;
  const chunkStallTimeoutMs = options.chunkStallTimeoutMs ?? 25_000;
  const turnTimeoutMs = options.turnTimeoutMs ?? 110_000;
  const backoff = options.baseBackoffMs ?? DEFAULT_BACKOFF_MS;
  const providerBackoff = options.providerBackoffMs ?? DEFAULT_PROVIDER_BACKOFF_MS;
  const statusThrottleMs = options.statusThrottleMs ?? 1_800;

  let lastError: unknown;
  let reduceReasoning = false;
  let providerFailures = 0;
  let limit = options.deadlineMs ?? Infinity;
  let creditLeft = Math.max(0, options.providerWaitCreditMs ?? Infinity);

  for (let attempt = 1; ; attempt += 1) {
    await options.onAttempt?.(attempt);
    const controller = new AbortController();
    const started = Date.now();
    let deadline = Math.min(started + turnTimeoutMs, limit);
    let firstChunkMs: number | null = null;
    let reasoningChunks = 0;
    let content = "";
    let finishReason: string | null = null;
    let chunkCount = 0;
    let usage: StreamUsage | null = null;
    const toolCalls = new Map<number, { id: string; name: string; arguments: string }>();
    const report = (outcome: StreamDiagnostics["outcome"], reason: string, error?: unknown) => {
      const requestId = error === undefined ? undefined : providerRequestId(error);
      options.onDiagnostic?.({ attempt, durationMs: Date.now() - started, firstChunkMs,
        chunkCount, reasoningChunks, outcome, reason, usage, status: providerStatus(error),
        ...(error === undefined ? {} : { error: providerErrorText(error) }),
        ...(requestId ? { requestId } : {}) });
    };
    const failureKind = (error: unknown) =>
      error instanceof ModelStreamTimeoutError ? error.kind : "provider_error";

    try {
      const iterable = await waitForStream(
        () => options.createStream(controller.signal, reduceReasoning,
          lastError instanceof ModelStreamTimeoutError && lastError.kind === "empty_stream"), controller, deadline,
        firstChunkTimeoutMs, "first_chunk_timeout",
      );
      const iterator = iterable[Symbol.asyncIterator]();
      let lastStatusLabel = "";
      let lastStatusAt = 0;
      let emittedReasoningHint = false;
      const streamStartedAt = Date.now();

      const maybeEmitStatus = async (label: string | null) => {
        if (!label || !options.onStatus || label === lastStatusLabel) return;
        const now = Date.now();
        if (now - lastStatusAt < statusThrottleMs) return;
        lastStatusLabel = label;
        lastStatusAt = now;
        await options.onStatus(label);
      };

      let interruption: string | undefined;
      try {
        while (true) {
          let step: IteratorResult<StreamChunkLike>;
          try {
            step = await waitForStream(() => iterator.next(), controller, deadline,
              chunkCount ? chunkStallTimeoutMs : firstChunkTimeoutMs,
              chunkCount ? "chunk_stall_timeout" : "first_chunk_timeout");
          } catch (error) {
            // Only salvage complete calls from this attempt. Never merge calls across retries.
            if (!isRetryableModelError(error) || ![...toolCalls.values()].some(isRecoverableCall)) throw error;
            interruption = failureKind(error);
            break;
          }
          if (step.done) break;
          firstChunkMs ??= Date.now() - started;
          chunkCount += 1;

          if (step.value.usage) {
            const promptTokens = Number(step.value.usage.prompt_tokens ?? 0);
            const cachedPromptTokens = Number(step.value.usage.prompt_tokens_details?.cached_tokens ?? 0);
            const completionTokens = Number(step.value.usage.completion_tokens ?? 0);
            const totalTokens = Number(step.value.usage.total_tokens ?? promptTokens + completionTokens);
            if (promptTokens > 0 || completionTokens > 0 || totalTokens > 0) {
              usage = {
                promptTokens: Math.max(0, Math.trunc(promptTokens)),
                cachedPromptTokens: Math.max(0, Math.trunc(cachedPromptTokens)),
                completionTokens: Math.max(0, Math.trunc(completionTokens)),
                totalTokens: Math.max(0, Math.trunc(totalTokens)),
              };
            }
          }

          const choice = step.value.choices?.[0];
          if (choice?.finish_reason) {
            finishReason = choice.finish_reason;
          }
          const delta = choice?.delta;
          if (!delta) continue;

          if (delta.content) {
            content += delta.content;
          }

          const hasReasoning = Boolean(delta.reasoning_content || delta.reasoning);
          if (hasReasoning) reasoningChunks++;
          if (hasReasoning || delta.tool_calls?.length) {
            deadline = Math.min(limit, started + Math.max(turnTimeoutMs, options.extendedTurnTimeoutMs ?? 0));
          }
          if (hasReasoning && !emittedReasoningHint && toolCalls.size === 0 && Date.now() - streamStartedAt > 3_000) {
            emittedReasoningHint = true;
            await maybeEmitStatus("Planning next build steps");
          }

          for (const toolDelta of delta.tool_calls ?? []) {
            const current = toolCalls.get(toolDelta.index) ?? { id: "", name: "", arguments: "" };
            current.id += toolDelta.id ?? "";
            current.name += toolDelta.function?.name ?? "";
            current.arguments += toolDelta.function?.arguments ?? "";
            toolCalls.set(toolDelta.index, current);

            const liveLabel = extractStreamingActivityLabel(current.name, current.arguments);
            if (liveLabel) {
              await maybeEmitStatus(liveLabel);
            }
          }
        }
      } finally {
        void iterator.return?.().catch(() => undefined);
      }

      const available = [...toolCalls.entries()];
      if (finishReason === null && available.length) interruption ??= "early_eof";
      const entries = interruption ? available.filter(([, call]) => isRecoverableCall(call)) : available;
      if ((!content.trim() || interruption) && !entries.some(([, call]) => call.name.trim())
        && finishReason !== "content_filter") {
        throw new ModelStreamTimeoutError("empty_stream", "Model stream closed without returning any text or tool calls.");
      }

      const calls: AccumulatedToolCall[] = entries
        .sort(([a], [b]) => a - b)
        .filter(([, call]) => call.name.trim().length > 0)
        .map(([, call]) => {
          const validJson = isCompleteJsonObject(call.arguments);
          return {
            id: call.id || crypto.randomUUID(),
            type: "function" as const,
            function: { name: call.name, arguments: call.arguments },
            ...(!validJson && (finishReason === "length" || !call.arguments.trim().endsWith("}"))
              ? { truncatedJson: true }
              : {}),
          };
        });

      const finish = finishReason === null ? "eof"
        : ["stop", "tool_calls", "length", "content_filter", "function_call"].includes(finishReason)
          ? finishReason : "other";
      report(interruption ? "recovered" : "completed", interruption ?? finish);
      return {
        content,
        calls,
        finishReason,
        chunkCount,
        usage,
      };
    } catch (error) {
      report("failed", failureKind(error), error);
      if (reasoningChunks && error instanceof ModelStreamTimeoutError) reduceReasoning = true;
      lastError = error;
      const provider = isProviderStatusError(error);
      if (provider) providerFailures += 1;
      // Provider rejections usually clear after a one-minute window, so they get more, longer waits.
      const attemptCap = provider ? maxProviderAttempts : maxAttempts;
      if (attempt >= attemptCap || !isRetryableModelError(error)) {
        throw error;
      }

      const explicitWait = retryAfterMsFromError(error);
      const schedule = provider ? providerBackoff : backoff;
      const index = provider ? providerFailures - 1 : attempt - 1;
      const baseWait = schedule[Math.min(index, schedule.length - 1)] ?? 4_000;
      const jitter = Math.floor(Math.random() * 350);
      const delayMs = explicitWait ?? baseWait + jitter;

      const credited = provider && options.creditProviderWaits === true ? Math.min(delayMs, creditLeft) : 0;
      limit += credited;
      creditLeft -= credited;
      if (Date.now() + delayMs + (options.minimumRetryWindowMs ?? 0) >= limit) throw error;
      const statusCode = providerStatus(error);
      const reason =
        error instanceof ModelStreamTimeoutError
          ? error.kind === "first_chunk_timeout"
            ? "Model took too long to start"
            : error.kind === "chunk_stall_timeout"
              ? "Model stream stalled"
              : "Model response interrupted"
          : statusCode === 429
            ? "Model rate limit reached"
            : "Temporary model connection hiccup";

      if (options.onStatus) {
        const seconds = Math.max(1, Math.round(delayMs / 1_000));
        await options.onStatus(provider
          ? `${statusCode === 429 ? "Model rate limit reached (HTTP 429)" : `Model provider returned HTTP ${statusCode}`}. Retrying in ${seconds} s (${attempt + 1}/${attemptCap})…`
          : `${reason} — retrying (${attempt + 1}/${maxAttempts})…`);
      }
      if (credited > 0) await options.onProviderWait?.(credited);

      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}
