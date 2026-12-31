import { describe, expect, it } from "vitest";
import { buildPreviewFrameSrc, buildPreviewShareableUrl, normalizePreviewRoute } from "./preview-route";

describe("preview route helpers", () => {
  it("normalizes user-typed relative paths and strips owner grant tokens", () => {
    expect(normalizePreviewRoute("")).toBe("/");
    expect(normalizePreviewRoute("checkout")).toBe("/checkout");
    expect(normalizePreviewRoute("  /packages/goa?guests=2  ")).toBe("/packages/goa?guests=2");
    expect(normalizePreviewRoute("/checkout?__cognix_preview_grant=secret-token&step=2")).toBe("/checkout?step=2");
    expect(normalizePreviewRoute("/?__cognix_preview_grant=secret-token")).toBe("/");
  });

  it("blocks external URLs, protocol-relative paths, backslashes, and control chars", () => {
    expect(normalizePreviewRoute("//evil.example/steal")).toBe("/");
    expect(normalizePreviewRoute("https://evil.example/steal")).toBe("/");
    expect(normalizePreviewRoute("javascript:alert(1)")).toBe("/");
    expect(normalizePreviewRoute("/\\evil.example")).toBe("/");
    expect(normalizePreviewRoute("/foo\r\nbar")).toBe("/");
  });

  it("preserves owner preview grants when building iframe navigation URLs", () => {
    const baseFrame = "https://studio-app.curatorsite.in/?__cognix_preview_grant=cg1.abc.sig";
    expect(buildPreviewFrameSrc(baseFrame, "/packages/goa?tab=pricing")).toBe(
      "https://studio-app.curatorsite.in/packages/goa?tab=pricing&__cognix_preview_grant=cg1.abc.sig",
    );
    expect(buildPreviewFrameSrc(baseFrame, "//evil.example/phish")).toBe(
      "https://studio-app.curatorsite.in/?__cognix_preview_grant=cg1.abc.sig",
    );
  });

  it("produces clean shareable preview URLs without leaking owner grant tokens", () => {
    const base = "https://studio-app.curatorsite.in/?__cognix_preview_grant=cg1.abc.sig";
    expect(buildPreviewShareableUrl(base, "/destinations?region=kerala")).toBe(
      "https://studio-app.curatorsite.in/destinations?region=kerala",
    );
  });
});
