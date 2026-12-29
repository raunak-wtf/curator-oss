import { describe, expect, it, vi } from "vitest";
import { approvedCloudPrompt } from "../agent-questions";
import { resolveAdaptiveTurnBudget } from "./loop-guard";
import { canSalvageBuild, capBuildStale, capRecovery, cloneBudget, starterBuildWindow, repairTurns, stoppedRunComplete, verificationFailure, buildDeadline, inspectionAdvice, isInspection, outputLimitAdvice, reusableBuild, streamPolicy, unsupportedStreamOptions } from "./build-progress";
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

  it("builds unbuilt changes once at the cap and shares the repair window", () => {
    const base = { used: false, changed: true, built: false, buildStale: true,
      repairUsed: false, elapsedMs: 90_000, progressMs: 80_000, stopMs: 180_000 };
    expect(capRecovery(base)).toEqual({ runBuild: true, modelTurns: 4 });
    expect(capRecovery({ ...base, repairUsed: true })).toEqual({ runBuild: true, modelTurns: 0 });
    expect(capRecovery({ ...base, buildStale: false })).toEqual({ runBuild: false, modelTurns: 4 });
    expect(capRecovery({ ...base, buildStale: false, repairUsed: true })).toBeNull();
    expect(capRecovery({ ...base, changed: false })).toBeNull();
    expect(capRecovery({ ...base, built: true })).toBeNull();
    expect(capRecovery({ ...base, used: true })).toBeNull();
    expect(capRecovery({ ...base, elapsedMs: 180_000 })).toEqual({ runBuild: true, modelTurns: 0 });
  });

  it("treats a build as stale when none ran, files changed or a later command ran", () => {
    const clean = { attemptedRootBuild: true, dirtyAfterBuild: false, commandAfterBuild: false };
    expect(capBuildStale(clean)).toBe(false);
    expect(capBuildStale({ ...clean, attemptedRootBuild: false })).toBe(true);
    expect(capBuildStale({ ...clean, dirtyAfterBuild: true })).toBe(true);
    expect(capBuildStale({ ...clean, commandAfterBuild: true })).toBe(true);
  });

  it("requires verification for changed, clone and Continue runs that stop", () => {
    const base = { security: false, planMode: false, cloneRun: false, changed: false, continued: false,
      verification: "The production build has not passed." };
    expect(stoppedRunComplete(base)).toBe(true);
    expect(stoppedRunComplete({ ...base, changed: true })).toBe(false);
    expect(stoppedRunComplete({ ...base, continued: true })).toBe(false);
    expect(stoppedRunComplete({ ...base, continued: true, verification: null })).toBe(true);
    expect(stoppedRunComplete({ ...base, cloneRun: true })).toBe(false);
    expect(stoppedRunComplete({ ...base, cloneRun: true, verification: null })).toBe(false);
    expect(stoppedRunComplete({ ...base, cloneRun: true, continued: true, verification: null })).toBe(true);
    expect(stoppedRunComplete({ ...base, cloneRun: true, changed: true, verification: null })).toBe(true);
    expect(stoppedRunComplete({ ...base, changed: true, security: true })).toBe(true);
    expect(stoppedRunComplete({ ...base, changed: true, planMode: true })).toBe(true);
  });

  it("raises a clone run to at least 24 turns and 480 s without shrinking a longer budget", () => {
    expect(cloneBudget({ category: "localized_edit" as const, turns: 16, ms: 270_000 }))
      .toEqual({ category: "frontend_new", turns: 24, ms: 480_000 });
    expect(cloneBudget({ turns: 30 }).turns).toBe(30);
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
it("only salvages saved build edits on transient provider failures", () => {
  for (const status of [429, 502, 503]) expect(canSalvageBuild(status, true, 1)).toBe(true);
  for (const status of [401, 403, null]) expect(canSalvageBuild(status, true, 1)).toBe(false);
  expect(canSalvageBuild(503, false, 2)).toBe(false);
  expect(canSalvageBuild(503, true, 0)).toBe(false);
});
