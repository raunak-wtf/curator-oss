import { expect, it } from "vitest";
import { canVerifyAtLimit, motionComparison, motionSheet, readyForCloneDraft, reviewClone, visualRepairTool } from "./clone-review";
import { cloneInstructions } from "./website-clone";

it("loads the vendored companion gates for clone builds", () => {
  const prompt = cloneInstructions("../fixture");
  for (const name of ["design-to-code", "interactive-showcases", "web-animations", "micro-interactions", "ui-review"]) {
    expect(prompt).toContain("### " + name);
  }
  expect(prompt).toContain("No layout shift");
});

it("detects missing behavior even on a matching screenshot and rejects partial probe logs", () => {
  const output = ["Measure                      other   this", "tabSetsWorking    3  1   <- differs",
    "accordionItemsWorking 1 1", "carouselsWorking 1 0", "onLoadAnimations 3 0",
    "loopingAnimations 1 1", "scrollTriggeredAnimations 0 0", "stickyBarsThatChange 0 0",
    "hoverResponding 10 9", "pressResponding 0 0", "unexpected 9 0"].join("\n");
  const gaps = motionComparison(output);
  expect(gaps).toEqual(["tabSetsWorking 1/3", "carouselsWorking 0/1", "onLoadAnimations 0/3"]);
  expect(motionSheet(gaps)).toBe("tabs-1");
  expect(motionSheet(["../../secret"])).toBeNull();
  expect(motionComparison(output.slice(0, 90))).toBeNull();
  expect(reviewClone([0, 0], gaps, 0).repair).toBe(true);
  expect(reviewClone([0, 0], gaps, 2, 0, 2, 3).repair).toBe(true);
  expect(reviewClone([0, 0], gaps, 2, 0, 2, 2).repair).toBe(false);
  expect(reviewClone([0, 0], gaps, 6, 0, 2, 3).repair).toBe(false);
});

it("allows scoped reads followed by edits without a second discovery loop", () => {
  const history = ["clone_website", "list_files", "read_files", "run_command", "run_command"];
  expect(readyForCloneDraft(history, true, 0)).toBe(true);
  expect(readyForCloneDraft(history.slice(0, 4), true, 0)).toBe(false);
  expect(readyForCloneDraft(history, false, 0)).toBe(false);
  expect(readyForCloneDraft(history, true, 1)).toBe(false);
  expect(motionSheet(["surface differs (mobile)"])).toBe("surface-motion");
  expect(visualRepairTool("read_files", 0)).toBe(true);
  expect(visualRepairTool("read_files", 2)).toBe(false);
  expect(visualRepairTool("batch_edit_files", 2)).toBe(true);
  expect(visualRepairTool("run_command", 0)).toBe(false);
});

it("respects the worse viewport and stops when additional repairs stall", () => {
  expect(reviewClone([0, 12], [], 1, 12).repair).toBe(true);
  expect(reviewClone([0, 12], [], 2, 12).repair).toBe(false);
  expect(reviewClone([0, 10], [], 2, 12).repair).toBe(true);
  expect(reviewClone([2, 10], [], 6, 12).repair).toBe(false);
  expect(reviewClone([0, 0], null, 0).repair).toBe(false);
});

it("only checks a current, successful build at the turn limit", () => {
  const ready = { passed: true, changed: true, pending: false, errors: 0, stale: false };
  expect(canVerifyAtLimit(ready)).toBe(true);
  for (const invalid of [{ passed: false }, { stale: true }, { errors: 1 }, { pending: true }, { changed: false }]) {
    expect(canVerifyAtLimit({ ...ready, ...invalid })).toBe(false);
  }
});

it("targets 99.99% in both views and keeps improving below one percent", () => {
  expect(reviewClone([0.01, 0.01], [], 0).repair).toBe(false);
  expect(reviewClone([0, 0.010001], [], 0).repair).toBe(true);
  expect(reviewClone([0.019, 0], [], 3, 0.022).repair).toBe(true);
  expect(reviewClone([0.019, 0], [], 3, 0.019).repair).toBe(false);
});
