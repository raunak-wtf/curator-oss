import { expect, it } from "vitest";
import { behaviorDiff, coverageLimits, evidenceBudget, motionSamples } from "./clone-motion";

const sample = (ms = 300, keyboard = true) => motionSamples({
  onLoad: [{ target: { label: "Welcome" }, durationMs: ms, easing: "ease-out",
    keyframes: [{ opacity: "0", transform: "translateY(20px)", script: "never include" }, { opacity: "1" }] }],
  loops: [], scrollTriggered: [], hover: [],
  scrollTracks: [{ target: { label: "Hero" }, frames: [{ y: 400, translate: "0 20px" }] }],
  widgets: { tablists: [{ tested: true, arrowKeysMoveFocus: keyboard, works: true,
    tabs: [{ label: "Design", selectedAfterClick: true }] }],
    disclosures: [{ label: "Hours", tested: true, opens: true, closesAgain: true }],
    carousels: [{ tested: true, nextButtonWorks: true, autoplays: false }] },
})!;

it("detects timing and keyboard differences with identical animation and widget counts", () => {
  const differences = behaviorDiff(sample(), sample(700, false));
  expect(differences.map(d => d.kind)).toEqual(["tabs", "entrance"]);
  expect(differences[1].expected).toMatchObject({ durationMs: 300, easing: "ease-out" });
  expect(differences[1].actual).toMatchObject({ durationMs: 700 });
  expect(JSON.stringify(differences)).not.toContain("never include");
  expect(behaviorDiff(sample(), sample().reverse())).toEqual([]);
});

it("tracks missing and extra behavior and preserves scroll positions", () => {
  const original = sample();
  expect(original.find(s => s.kind === "scroll")?.spec.positions).toEqual([{ y: 400, translate: "0 20px" }]);
  expect(behaviorDiff(original, original.slice(1))[0].actual).toBeNull();
  expect(behaviorDiff(original.slice(1), original)[0].expected).toBeNull();
  expect(motionSamples({})).toBeNull();
});

it("keeps distinct motion categories in a bounded context", () => {
  const entries = [...Array(30).fill({ kind: "hover" }), { kind: "tabs" }];
  const chosen = evidenceBudget(entries, 55);
  expect(chosen[1].kind).toBe("tabs");
  expect(JSON.stringify(chosen).length).toBeLessThanOrEqual(56);
});
it("distinguishes frozen, looping, pointer-driven and coasting surfaces without comparing exact frame times", () => {
  const capture = (idle: number, right: number, coast: number, ms = 120) => motionSamples({
    widgets: {}, onLoad: [], loops: [], hover: [], scrollTriggered: [],
    surfaces: { samples: [{ pointer: true, trace: [
      { phase: "idle", changedPct: idle }, { phase: "right", changedPct: right, ms },
      { phase: "coast", changedPct: coast },
    ] }] },
  })!;
  const spring = capture(0, 6, 3);
  expect(behaviorDiff(spring, capture(0, 5, 4, 150))).toEqual([]);
  expect(behaviorDiff(spring, capture(0, 5, 0))).toHaveLength(1);
  expect(behaviorDiff(capture(80, 90, 90), capture(0, 0, 0))).toHaveLength(1);
  expect(behaviorDiff(spring, [])).toHaveLength(1);
});

it("reports partial coverage instead of treating unreachable content as a match", () => {
  expect(coverageLimits({ widgets: { embeds: [{}], menus: [{}] }, surfaces: { unavailable: 1 },
    hover: [{ skipped: "covered" }], warnings: ["unknown"] })).toEqual([
    "unobserved or covered surfaces", "embedded frames", "menu states", "untested controls", "partial probe",
  ]);
  expect(coverageLimits({ widgets: { canvases: [{}] } })).toContain("unobserved or covered surfaces");
  expect(coverageLimits({ widgets: {}, surfaces: { unavailable: 0 } })).toEqual([]);
});

it("projects bounded geometry and reports shifted canvases without copying markup", () => {
  const scene = (x: number) => motionSamples({ widgets: {}, onLoad: [], loops: [], hover: [], scrollTriggered: [],
    layout: [{ tag: "canvas", x, width: 300, bufferWidth: 600, html: "never include" }],
    surfaces: { samples: [{ colors: [{ rgb: "#abcdef", source: "never include" }] }] },
  })!;
  expect(JSON.stringify(scene(0))).not.toContain("never include");
  expect(behaviorDiff(scene(0), scene(2))).toEqual([{ kind: "layout", label: "canvas 1",
    expected: { x: 0, width: 300, bufferWidth: 600 }, actual: { x: 2, width: 300, bufferWidth: 600 } }]);
});

it("detects changes in the period and amplitude of fitted loops", () => {
  const field = (periodMs: number, amplitude = 80) => [{ kind: "surface", label: "surface 1",
    spec: { estimatedSine: { channel: "B", midpoint: 120, periodMs, amplitude } } }];
  expect(behaviorDiff(field(3000), field(3040, 81))).toEqual([]);
  expect(behaviorDiff(field(3000), field(4000))).toHaveLength(1);
  expect(behaviorDiff(field(3000), field(3000, 60))).toHaveLength(1);
});
