import { describe, expect, it } from "vitest";
import {
  LOW_CREDITS_THRESHOLD_HUNDREDTHS,
  MAX_BUILD_RUN_CREDITS_HUNDREDTHS,
  MAX_PLAN_RUN_CREDITS_HUNDREDTHS,
  PRO_MONTHLY_CREDITS_HUNDREDTHS,
  PRO_PLAN_NAME,
  PRO_PLAN_PRICE_CENTS,
  calculateAgentCredits,
  estimateTokensFromChars,
  formatCredits,
  formatCurrencyCents,
} from "./credits";

describe("Token-based credit calculation", () => {
  it("configures a single $10/month Curator Pro plan with 90 monthly credits and 3-credit low warning threshold", () => {
    expect(PRO_PLAN_NAME).toBe("Curator Pro");
    expect(PRO_PLAN_PRICE_CENTS).toBe(1000);
    expect(PRO_MONTHLY_CREDITS_HUNDREDTHS).toBe(9000);
    expect(LOW_CREDITS_THRESHOLD_HUNDREDTHS).toBe(300);
    expect(formatCurrencyCents(PRO_PLAN_PRICE_CENTS)).toBe("$10");
    expect(formatCredits(PRO_MONTHLY_CREDITS_HUNDREDTHS)).toBe("90");
  });

  it("charges 0.50 floor for read-only Q&A and 0.75 floor for light UI edits", () => {
    const readOnly = calculateAgentCredits({
      mode: "build",
      promptTokens: 6_000,
      completionTokens: 800,
      turns: 1,
      toolCalls: 1,
      filesChanged: 0,
      commandsRun: 0,
      cloudActions: 0,
      durationMs: 2_500,
    });
    expect(readOnly.creditsHundredths).toBe(50);
    expect(readOnly.complexityTier).toBe("light");

    const lightEdit = calculateAgentCredits({
      mode: "build",
      promptTokens: 15_000,
      completionTokens: 2_000,
      turns: 2,
      toolCalls: 2,
      filesChanged: 1,
      commandsRun: 0,
      cloudActions: 0,
      durationMs: 4_500,
    });
    expect(lightEdit.creditsHundredths).toBe(75);
    expect(lightEdit.complexityTier).toBe("light");
    expect(lightEdit.description).toContain("15K in / 2K out");
  });

  it("charges 1.00 base credit + discounted token usage in Plan mode", () => {
    const simplePlan = calculateAgentCredits({
      mode: "plan",
      promptTokens: 5_000,
      completionTokens: 1_500,
      turns: 1,
      toolCalls: 0,
      filesChanged: 0,
      commandsRun: 0,
      cloudActions: 0,
      durationMs: 3_000,
    });
    expect(simplePlan.creditsHundredths).toBeGreaterThanOrEqual(100);
    expect(simplePlan.creditsHundredths).toBeLessThanOrEqual(115);

    const deepPlan = calculateAgentCredits({
      mode: "plan",
      promptTokens: 200_000,
      cachedPromptTokens: 60_000,
      completionTokens: 12_000,
      turns: 5,
      toolCalls: 12,
      filesChanged: 0,
      commandsRun: 0,
      cloudActions: 0,
      durationMs: 25_000,
    });
    expect(deepPlan.creditsHundredths).toBeGreaterThan(simplePlan.creditsHundredths);
    expect(deepPlan.creditsHundredths).toBeLessThanOrEqual(MAX_PLAN_RUN_CREDITS_HUNDREDTHS);
  });

  it("discounts cached prompt tokens relative to uncached input tokens", () => {
    const uncached = calculateAgentCredits({
      mode: "build",
      promptTokens: 400_000,
      cachedPromptTokens: 0,
      completionTokens: 20_000,
      turns: 8,
      toolCalls: 14,
      filesChanged: 6,
      commandsRun: 2,
      cloudActions: 0,
      durationMs: 60_000,
    });
    const mostlyCached = calculateAgentCredits({
      mode: "build",
      promptTokens: 400_000,
      cachedPromptTokens: 300_000,
      completionTokens: 20_000,
      turns: 8,
      toolCalls: 14,
      filesChanged: 6,
      commandsRun: 2,
      cloudActions: 0,
      durationMs: 60_000,
    });
    expect(mostlyCached.creditsHundredths).toBeLessThan(uncached.creditsHundredths);
    expect(uncached.creditsHundredths).toBe(380); // 300 + 70 + 10 = 380
    expect(mostlyCached.creditsHundredths).toBe(215); // 75 + 60 + 70 + 10 = 215
  });

  it("scales sustainably for full-stack builds and respects the 25-credit per-run cap", () => {
    const fullStack = calculateAgentCredits({
      mode: "build",
      promptTokens: 900_000,
      cachedPromptTokens: 350_000,
      completionTokens: 45_000,
      turns: 14,
      toolCalls: 26,
      filesChanged: 16,
      commandsRun: 6,
      cloudActions: 3,
      durationMs: 180_000,
    });
    expect(fullStack.creditsHundredths).toBe(715); // 412.5 + 70 + 157.5 + 30 + 45 = 715
    expect(fullStack.complexityTier).toBe("extended");
    expect(fullStack.creditsHundredths % 5).toBe(0);

    const runaway = calculateAgentCredits({
      mode: "build",
      promptTokens: 10_000_000,
      completionTokens: 500_000,
      turns: 50,
      toolCalls: 100,
      filesChanged: 40,
      commandsRun: 30,
      cloudActions: 5,
      durationMs: 600_000,
    });
    expect(runaway.creditsHundredths).toBe(MAX_BUILD_RUN_CREDITS_HUNDREDTHS);
  });

  it("estimates tokens safely and formats fractional credits cleanly", () => {
    expect(estimateTokensFromChars(0)).toBe(0);
    expect(estimateTokensFromChars(400)).toBe(100);
    expect(formatCredits(50)).toBe("0.50");
    expect(formatCredits(125)).toBe("1.25");
    expect(formatCredits(5000)).toBe("50");
  });
});
