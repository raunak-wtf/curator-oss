import { describe, expect, it, vi } from "vitest";
import { buildDeadline, inspectionAdvice, isInspection, reusableBuild, streamPolicy, unsupportedStreamOptions } from "./build-progress";
import { streamModelTurnWithRetry } from "./model-stream";

describe("bounded progress and recovery", () => {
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
