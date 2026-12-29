import { expect, it } from "vitest";
import { estimatePulse } from "./clone-pulse";

it("estimates a flat color pulse independently of capture phase", () => {
  for (const phase of [0, 1.3, 2.7]) {
    const frames = [0, 300, 530, 900, 1130, 1360, 1800].map(pageMs => ({
      pageMs, center: "#2244" + Math.round(130 + 92 * Math.sin(pageMs * Math.PI / 1300 + phase)).toString(16),
    }));
    const pulse = estimatePulse(frames)!;
    expect(pulse.channel).toBe("B");
    expect(Math.abs(pulse.periodMs - 2600)).toBeLessThan(50);
    expect(Math.abs(pulse.amplitude - 92)).toBeLessThan(3);
    expect(estimatePulse(frames.slice(1))).toBeUndefined();
    expect(estimatePulse(frames.reverse())).toBeUndefined();
  }
});

it("does not infer a pulse from static or erratic color samples", () => {
  const trace = Array.from({ length: 7 }, (_, i) => ({ pageMs: 300 * i, center: "#222222" }));
  expect(estimatePulse(trace)).toBeUndefined();
  trace[1].center = "#ff2222";
  expect(estimatePulse(trace)).toBeUndefined();
});
