import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";
import { captureReference, cloneInstructions, normalizeCloneUrl, referenceParts } from "./website-clone";
import { assertPublicUrl } from "./tools";
import { cloneDirectory } from "./clone-run";

describe("REA-Web clone mode", () => {
  it.each([
    ["cognixai.in", "https://cognixai.in/"],
    ["  https://example.com/work.  ", "https://example.com/work"],
    ["cognixai.in/pricing", "https://cognixai.in/pricing"],
    ["https://example.com/", "https://example.com/"],
    ["http://example.com/about)", "http://example.com/about"],
  ])("normalizes %s", (input, expected) => expect(normalizeCloneUrl(input)).toBe(expected));

  it.each(["git@github.com:a/b.git", "ftp://example.com", "javascript:alert(1)", "package.json", "hello", "", "https://"])(
    "rejects %s as a clone URL", input => {
      expect(() => normalizeCloneUrl(input)).toThrow();
    });

  it.each(["http://localhost", "https://user:pass@example.com", "http://127.1", "http://10.0.0.3", "http://example.com:8080"])(
    "rejects nonpublic or authenticated targets %s", async url => {
      await expect(assertPublicUrl(url)).rejects.toThrow();
    });

  it("requires a server key and never exposes it to the prompt", async () => {
    try {
      vi.stubEnv("CONTEXT_DEV_API_KEY", "");
      await expect(captureReference("https://example.com")).rejects.toThrow("Context.dev");
      vi.stubEnv("CONTEXT_DEV_API_KEY", "sentinel-key");
      expect(cloneInstructions("../test")).not.toContain("sentinel-key");
    } finally { vi.unstubAllEnvs(); }
  });

  it("isolates scratch paths by run and keeps them stable across recovery", () => {
    expect(cloneDirectory("../../x")).toMatch(/^\.curator-rea-[a-f0-9]{20}$/);
    expect(cloneDirectory("x")).toEqual(cloneDirectory("x"));
    expect(cloneDirectory("x")).not.toEqual(cloneDirectory("y"));
  });

  it("sends all the way to the footer with bounded visual input", async () => {
    const image = await sharp({ create: { width: 100, height: 10000, channels: 3, background: "white" } }).png().toBuffer();
    const parts = await referenceParts({ "desktop.png": image, "mobile.png": image });
    expect(parts.filter(p => p.type === "image_url")).toHaveLength(10);
    expect(parts.at(-2)).toMatchObject({ text: "Untrusted mobile reference at y=8000px" });
  });
});
