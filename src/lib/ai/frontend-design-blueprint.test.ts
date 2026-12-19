import { expect, it } from "vitest";
import { createFrontendDesignBlueprint, renderFrontendDesignBlueprint } from "./frontend-design-blueprint";

const request = { prompt: "Build a finance dashboard", projectId: "a", isNewProject: true };
const direction = (changes: Partial<typeof request> & { hasVisualReference?: boolean }) =>
  renderFrontendDesignBlueprint(createFrontendDesignBlueprint({ ...request, ...changes }));

it("varies composition, palette inspiration and type across projects and stays stable on retries", () => {
  const directions = Array.from({ length: 50 }, (_, i) => direction({ projectId: String(i) }));
  expect(new Set(directions).size).toBeGreaterThan(25);
  for (const part of [0, 1, 2]) {
    expect(new Set(directions.map(d => d.split(/Derive color from | and typography from |\. For this fresh project/)[part])).size).toBeGreaterThan(2);
  }
  expect(direction({ projectId: "0" })).toBe(directions[0]);
});

it("explores a new palette when asked to create one and respects supplied values", () => {
  expect(direction({ prompt: "Create a ceramics studio site with 3 hex palette tokens" })).toContain("CSS HSL hue");
  expect(direction({ prompt: "Use a navy and gold palette" })).toBe("");
  expect(direction({ prompt: "Use hsl(155 40% 60%)" })).toBe("");
});

it("keeps references, explicit choices and existing projects free of exploration cues", () => {
  expect(direction({ hasVisualReference: true })).toBe("");
  expect(direction({ prompt: "Create a site using our brand palette" })).toBe("");
  expect(direction({ prompt: "Build a site in #ffc000" })).toBe("");
  expect(direction({ isNewProject: false })).toBe("");
});

it("retains preview review for major edits and skips it for small edits and backend work", () => {
  const edit = (prompt: string) => createFrontendDesignBlueprint({ ...request, prompt, isNewProject: false });
  expect(edit("Redesign the dashboard")?.depth).toBe("deep");
  expect(edit("Adjust the button animation")?.depth).toBe("lightweight");
  expect(edit("Fix webhook retries")).toBeNull();
  expect(createFrontendDesignBlueprint({ ...request, prompt: "Build an API" })).toBeNull();
});
