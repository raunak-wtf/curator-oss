import { describe, expect, it, vi } from "vitest";
import { createTokenPacer } from "./token-pacer";
import { getModelTokensPerMinuteLimit } from "../feature-flags";

function clock(start = 1_000_000) {
  let current = start;
  return { now: () => current, advance: (ms: number) => { current += ms; } };
}

describe("token pacer", () => {
  it("does not wait while the window stays under the limit", async () => {
    const time = clock();
    const sleep = vi.fn(async () => {});
    const pacer = createTokenPacer({ limit: 100_000, now: time.now, sleep });
    pacer.record(40_000);
    time.advance(5_000);
    pacer.record(40_000);
    expect(pacer.delayFor(20_000)).toBe(0);
    expect(await pacer.pace(20_000)).toBe(0);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("waits until enough old entries leave the one-minute window", async () => {
    const time = clock();
    const sleep = vi.fn(async (ms: number) => { time.advance(ms); });
    const onWait = vi.fn();
    const pacer = createTokenPacer({ limit: 100_000, now: time.now, sleep });
    pacer.record(60_000);
    time.advance(10_000);
    pacer.record(30_000);
    time.advance(20_000);
    // 90k in the window; 30k more fits only after the first entry ages out at 60 s.
    expect(pacer.delayFor(30_000)).toBe(30_000);
    expect(await pacer.pace(30_000, onWait)).toBe(30_000);
    expect(onWait).toHaveBeenCalledWith(30_000);
    expect(sleep).toHaveBeenCalledWith(30_000);
    expect(pacer.delayFor(30_000)).toBe(0);
  });

  it("caps the wait at maxWaitMs", () => {
    const time = clock();
    const pacer = createTokenPacer({ limit: 100_000, maxWaitMs: 10_000, now: time.now });
    pacer.record(100_000);
    expect(pacer.delayFor(10_000)).toBe(10_000);
  });

  it("replaces an estimate with the provider-reported count", () => {
    const time = clock();
    const pacer = createTokenPacer({ limit: 100_000, now: time.now });
    const handle = pacer.record(90_000);
    expect(pacer.delayFor(20_000)).toBeGreaterThan(0);
    pacer.update(handle, 50_000);
    expect(pacer.delayFor(20_000)).toBe(0);
  });

  it("never waits when the limit is 0", async () => {
    const time = clock();
    const sleep = vi.fn(async () => {});
    const pacer = createTokenPacer({ limit: 0, now: time.now, sleep });
    pacer.record(5_000_000);
    expect(pacer.delayFor(5_000_000)).toBe(0);
    expect(await pacer.pace(5_000_000)).toBe(0);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("reads COGNIX_MODEL_TPM_SOFT_LIMIT with a default, an off switch and clamping", () => {
    expect(getModelTokensPerMinuteLimit({})).toBe(170_000);
    expect(getModelTokensPerMinuteLimit({ COGNIX_MODEL_TPM_SOFT_LIMIT: "off" })).toBe(0);
    expect(getModelTokensPerMinuteLimit({ COGNIX_MODEL_TPM_SOFT_LIMIT: "0" })).toBe(0);
    expect(getModelTokensPerMinuteLimit({ COGNIX_MODEL_TPM_SOFT_LIMIT: "500" })).toBe(10_000);
    expect(getModelTokensPerMinuteLimit({ COGNIX_MODEL_TPM_SOFT_LIMIT: "9000000" })).toBe(2_000_000);
    expect(getModelTokensPerMinuteLimit({ COGNIX_MODEL_TPM_SOFT_LIMIT: "250000" })).toBe(250_000);
  });
});
