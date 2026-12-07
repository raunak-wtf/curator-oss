import type { CreditComplexityTier } from "./types";

/** Single paid plan: $10/month Curator Pro with 90 monthly credits and no free tier. */
export const PRO_PLAN_CODE = "pro_monthly";
export const PRO_PLAN_NAME = "Curator Pro";
export const PRO_PLAN_PRICE_CENTS = 1000; // $10.00 / month
export const PRO_PLAN_CURRENCY = "USD";

/**
 * Stored in credit hundredths (100 = 1.00 credit) to prevent floating-point drift.
 * 90.00 monthly credits at $10/mo (~$0.111 / credit).
 */
export const PRO_MONTHLY_CREDITS_HUNDREDTHS = 9_000;
/** Unused monthly credits roll over on renewal up to 2x monthly allowance (180.00 credits). */
export const PRO_MAX_ROLLOVER_CREDITS_HUNDREDTHS = 18_000;
/** Threshold below which a low-credit warning appears above the prompt input (3.00 credits). */
export const LOW_CREDITS_THRESHOLD_HUNDREDTHS = 300;

/**
 * Transparent token-based metering rates (in credit hundredths per 100,000 tokens):
 * - Uncached input tokens:  0.75 credits / 100K tokens
 * - Cached input tokens:    0.20 credits / 100K tokens (prompt-cache discount)
 * - Output tokens:          3.50 credits / 100K tokens
 */
export const CREDITS_PER_100K_INPUT_HUNDREDTHS = 75;
export const CREDITS_PER_100K_CACHED_INPUT_HUNDREDTHS = 20;
export const CREDITS_PER_100K_OUTPUT_HUNDREDTHS = 350;
export const MAX_BUILD_RUN_CREDITS_HUNDREDTHS = 2_500; // 25.00 credit per-run safety cap
export const MAX_PLAN_RUN_CREDITS_HUNDREDTHS = 600; // 6.00 credit per-run safety cap

export type AgentCreditInput = {
  mode: "build" | "plan" | "security";
  promptTokens: number;
  cachedPromptTokens?: number;
  completionTokens: number;
  turns: number;
  toolCalls: number;
  filesChanged: number;
  commandsRun: number;
  cloudActions: number;
  durationMs: number;
};

export type AgentCreditCalculation = {
  /** Deducted credits in hundredths (e.g. 75 = 0.75 credits, 425 = 4.25 credits). */
  creditsHundredths: number;
  /** Human-readable complexity bucket. */
  complexityTier: CreditComplexityTier;
  /** Short breakdown string stored in the ledger. */
  description: string;
};

function safeInt(value: number, min = 0, fallback = min): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.trunc(value));
}

function roundToNearestFiveHundredths(hundredths: number): number {
  if (!Number.isFinite(hundredths)) return 5;
  return Math.max(5, Math.round(hundredths / 5) * 5);
}

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`;
  return String(tokens);
}

/**
 * Calculates token-based credits for an agent run.
 *
 * Primary driver is actual LLM token consumption (separating uncached input, cached input,
 * and completion tokens), plus a small compute/cloud surcharge for sandbox commands and
 * managed Cloud actions:
 * - Quick Q&A / read-only:         ~0.50 credits
 * - Light UI tweak (1–2 files):    ~0.75–1.00 credits
 * - Plan mode:                     1.00 base credit + token usage (up to 6.00)
 * - Standard feature / audit:      ~1.25–2.75 credits
 * - New V1 app / full-stack build: ~3.50–7.50+ credits (capped at 25.00 per run)
 */
export function calculateAgentCredits(input: AgentCreditInput): AgentCreditCalculation {
  const promptTokens = safeInt(input.promptTokens, 0);
  const cachedPromptTokens = Math.min(promptTokens, safeInt(input.cachedPromptTokens ?? 0, 0));
  const uncachedPromptTokens = Math.max(0, promptTokens - cachedPromptTokens);
  const completionTokens = safeInt(input.completionTokens, 0);
  const filesChanged = safeInt(input.filesChanged, 0);
  const commandsRun = safeInt(input.commandsRun, 0);
  const cloudActions = safeInt(input.cloudActions, 0);

  // Core token charge in hundredths of a credit
  const tokenCharge =
    (uncachedPromptTokens / 100_000) * CREDITS_PER_100K_INPUT_HUNDREDTHS +
    (cachedPromptTokens / 100_000) * CREDITS_PER_100K_CACHED_INPUT_HUNDREDTHS +
    (completionTokens / 100_000) * CREDITS_PER_100K_OUTPUT_HUNDREDTHS;

  let rawHundredths: number;

  if (input.mode === "plan") {
    // Plan Mode: 1.00 base credit + discounted read-only token usage
    rawHundredths = Math.min(MAX_PLAN_RUN_CREDITS_HUNDREDTHS, Math.max(100, 100 + tokenCharge * 0.7));
  } else {
    // Build & Security Mode: token-first metering + modest sandbox/cloud overhead
    const infraOverhead = Math.min(100, commandsRun * 5) + cloudActions * 15;
    const minFloor = filesChanged > 0 || commandsRun > 0 || cloudActions > 0 ? 75 : 50;
    rawHundredths = Math.min(MAX_BUILD_RUN_CREDITS_HUNDREDTHS, Math.max(minFloor, tokenCharge + infraOverhead));
  }

  const creditsHundredths = roundToNearestFiveHundredths(rawHundredths);

  const complexityTier: CreditComplexityTier =
    creditsHundredths <= 100
      ? "light"
      : creditsHundredths <= 275
        ? "standard"
        : creditsHundredths <= 600
          ? "heavy"
          : "extended";

  const parts: string[] = [];
  if (input.mode === "plan") {
    parts.push("Plan mode");
  } else if (input.mode === "security") {
    parts.push("Security review");
  } else {
    parts.push("Build run");
  }
  if (promptTokens > 0 || completionTokens > 0) {
    parts.push(`${formatCompactTokens(promptTokens)} in / ${formatCompactTokens(completionTokens)} out`);
  }
  if (filesChanged > 0) parts.push(`${filesChanged} ${filesChanged === 1 ? "file" : "files"}`);
  if (cloudActions > 0) parts.push(`${cloudActions} cloud`);

  return {
    creditsHundredths,
    complexityTier,
    description: parts.join(" · "),
  };
}

/** Fallback token estimator when an OpenAI-compatible gateway omits `usage` in streaming mode (~4 chars/token). */
export function estimateTokensFromChars(charCount: number): number {
  if (!Number.isFinite(charCount) || charCount <= 0) return 0;
  return Math.max(1, Math.ceil(charCount / 4));
}

export function formatCredits(creditsHundredths: number): string {
  const safe = Number.isFinite(creditsHundredths) ? creditsHundredths : 0;
  const value = safe / 100;
  return value.toLocaleString("en-US", {
    minimumFractionDigits: value % 1 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  });
}

export function formatCurrencyCents(cents: number, currency = "USD"): string {
  const safe = Number.isFinite(cents) ? cents : 0;
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
    minimumFractionDigits: safe % 100 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  }).format(safe / 100);
}
