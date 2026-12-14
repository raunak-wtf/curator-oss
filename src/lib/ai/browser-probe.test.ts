import { expect, it } from "vitest";
import { parseBrowserProbe } from "./browser-probe";

const layouts = [390, 768, 1440].map(width => ({
  width, overflow: 0, hasContent: true, missingAlt: 0, brokenImages: 0,
}));
const report = { layouts, errors: 0, failedRequests: 0 };

it("requires complete browser evidence across all three widths", () => {
  expect(parseBrowserProbe(JSON.stringify(report))?.clean).toBe(true);
  expect(parseBrowserProbe("HTTP/1.1 200 OK")).toBeNull();
  expect(parseBrowserProbe(JSON.stringify({ ...report, layouts: layouts.slice(1) }))).toBeNull();
  expect(parseBrowserProbe(JSON.stringify({ ...report, layouts: [...layouts].reverse() }))).toBeNull();
});

it("flags mobile overflow, missing content and browser errors", () => {
  for (const issue of [{ overflow: 12 }, { hasContent: false }, { missingAlt: 1 }, { brokenImages: 1 }]) {
    const rows = [{ ...layouts[0], ...issue }, ...layouts.slice(1)];
    expect(parseBrowserProbe(JSON.stringify({ ...report, layouts: rows }))?.clean).toBe(false);
  }
  for (const issue of [{ errors: 1 }, { failedRequests: 1 }]) {
    expect(parseBrowserProbe(JSON.stringify({ ...report, ...issue }))?.clean).toBe(false);
  }
});
