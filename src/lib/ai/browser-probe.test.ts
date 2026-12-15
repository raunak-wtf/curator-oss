import { expect, it } from "vitest";
import { hasPreviewErrorPage, parseBrowserProbe } from "./browser-probe";

it("recognizes streamed error pages even after a successful HTTP status", () => {
  expect(hasPreviewErrorPage('HTTP/1.1 200 OK\r\n\r\n<html id="__next_error__">')).toBe(true);
  expect(hasPreviewErrorPage('<script>self.__next_f.push("NEXT_HTTP_ERROR_FALLBACK;404")</script>')).toBe(true);
  expect(hasPreviewErrorPage("<html><body>Not found in the FAQ?</body></html>")).toBe(false);
});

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
