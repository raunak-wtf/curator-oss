import { describe, expect, it, vi } from "vitest";
import { approvedCloudPrompt } from "../agent-questions";
import { resolveAdaptiveTurnBudget } from "./loop-guard";
import { starterBuildWindow, repairTurns, verificationFailure, buildDeadline, inspectionAdvice, isInspection, outputLimitAdvice, reusableBuild, streamPolicy, unsupportedStreamOptions } from "./build-progress";
import { streamModelTurnWithRetry } from "./model-stream";

describe("bounded progress and recovery", () => {
  it("reserves time for a starter build and repairs even when a model stalls", () => {
    expect(starterBuildWindow(230_000)).toEqual({ modelMs: 140_000, reserve: 90_000 });
    expect(starterBuildWindow(40_000)).toEqual({ modelMs: 20_000, reserve: 20_000 });
  });
  it("reduces batch size after provider cutoffs within useful bounds", () => {
    expect(outputLimitAdvice(0)).toContain("1200 characters");
    expect(outputLimitAdvice(4000)).toContain("2600 characters");
    expect(outputLimitAdvice(100000)).toContain("6000 characters");
  });
  it("only falls back for relevant provider field rejections", () => {
    const error = Object.assign(Error("请求中存在目标接口不支持的字段"), { status: 400 });
    expect(unsupportedStreamOptions("olympus/apex", error)).toBe(true);
    expect(unsupportedStreamOptions("other", error)).toBe(false);
    expect(unsupportedStreamOptions("olympus/apex", Object.assign(Error("unauthorized"), {status:401}))).toBe(false);
    expect(unsupportedStreamOptions("olympus/apex", Object.assign(Error("bad request"), {status:400}))).toBe(false);
  });
  it("keeps the base budget for idle builds and caps late progress", () => {
    expect(buildDeadline(270000, 0, false)).toBe(270000);
    expect(buildDeadline(270000, 10000, false)).toBe(270000);
    expect(buildDeadline(270000, 250000, false)).toBe(340000);
    expect(buildDeadline(270000, 265000, true)).toBe(325000);
    expect(buildDeadline(270000, 389000, false)).toBe(390000);
  });
  it("allows a slow first token without paying for a second request", async () => {
    vi.useFakeTimers();
    try {
      const createStream = vi.fn(async () => {
        await new Promise(resolve => setTimeout(resolve, 48000));
        return (async function* () {
          yield { choices: [{ delta: { content: "ready" }, finish_reason: "stop" }] };
        })();
      });
      const promise = streamModelTurnWithRetry({createStream, ...streamPolicy("olympus/apex", 90000)});
      await vi.advanceTimersByTimeAsync(49000);
      await expect(promise).resolves.toMatchObject({ content:"ready" });
      expect(createStream).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });
  it("keeps a delayed Apex tool stream after the opening role chunk", async () => {
    vi.useFakeTimers();
    try {
      const createStream = vi.fn(async () => (async function* () {
        yield { choices: [{ delta: {} }] };
        await new Promise(resolve => setTimeout(resolve, 41000));
        yield { choices: [{ delta: { tool_calls: [{ index: 0, id: "id",
          function: { name: "read_file", arguments: '{"path":"page.tsx"}' } }] }, finish_reason: "tool_calls" }] };
      })());
      const result = streamModelTurnWithRetry({ createStream, ...streamPolicy("olympus/apex", 90000) });
      await vi.advanceTimersByTimeAsync(42000);
      expect((await result).calls[0].function.name).toBe("read_file");
      expect(createStream).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });
  it("skips retries that leave no useful execution window", async () => {
    const createStream = vi.fn(async () => { throw Object.assign(Error("busy"), {status:503}); });
    await expect(streamModelTurnWithRetry({
      createStream, deadlineMs: Date.now()+12000, minimumRetryWindowMs:15000,
    })).rejects.toThrow("busy");
    expect(createStream).toHaveBeenCalledOnce();
    expect(streamPolicy("other", 90000).maxAttempts).toBe(3);
    expect(streamPolicy("olympus/apex", 18000).maxAttempts).toBe(1);
  });
  it("never reuses background, flagged or compound commands", () => {
    expect(reusableBuild("npm run build", false)).toBe("npm run build");
    expect(reusableBuild("npm run build", true)).toBeNull();
    for (const command of ["npm run build -- --debug", "npm run build && echo done", "cd demo && npm run build"]) {
      expect(reusableBuild(command, false)).toBeNull();
    }
    expect(isInspection("read_files")).toBe(true);
    expect(isInspection("run_command")).toBe(false);
    expect(isInspection("unknown")).toBe(false);
    expect(inspectionAdvice(true,true,false)).toContain("inspect_preview");
    expect(inspectionAdvice(true,true,true)).toContain("Summarize");
  });
});

describe("build completion gates", () => {
  it("preserves full-stack capacity after Cloud approval, including an existing sandbox", () => {
    const input = { mode: "build" as const, isNewProject: false, cloudFeaturesCount: 0, hasVisualSelections: false };
    const prompt = approvedCloudPrompt(["database", "auth", "storage"]);
    expect(resolveAdaptiveTurnBudget({ ...input, prompt })).toMatchObject({ category: "fullstack_new", hardBudget: 30 });
    expect(resolveAdaptiveTurnBudget({ ...input, prompt: "Update my logo" }).category).toBe("localized_edit");
  });

  it("grants a single repair window only on recent progress with time left", () => {
    expect(repairTurns(false, 90_000, 80_000, 180_000)).toBe(4);
    expect(repairTurns(true, 90_000, 80_000, 180_000)).toBe(0);
    expect(repairTurns(false, 90_000, 10_000, 180_000)).toBe(0);
    expect(repairTurns(false, 90_000, 80_000, 95_000)).toBe(0);
    expect(repairTurns(false, 100, 0, 180_000)).toBe(0);
  });

  it("never promotes a partial or HTTP-only result to a finished build", () => {
    expect(verificationFailure(false, true, "clean")).toMatch(/production/);
    expect(verificationFailure(true, false, "clean")).toMatch(/server/);
    for (const state of ["unchecked", "unavailable", "issues"]) {
      expect(verificationFailure(true, true, state)).toMatch(/browser/);
    }
    expect(verificationFailure(true, true, "clean")).toBeNull();
  });
});
