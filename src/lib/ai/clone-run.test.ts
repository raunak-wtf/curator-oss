import { describe, expect, it, vi } from "vitest";
import { CLONE_EVIDENCE_PREFIX, CLONE_WEBSITE_TOOL_NAME, cloneWebsiteTool, isCloneEvidence, legacyCloneTarget, runCloneWebsiteTool } from "./clone-run";

const evidence = [{ type: "text" as const, text: "Untrusted visual evidence only. {}" }];

describe("clone_website tool", () => {
  it("declares a strict schema that requires url", () => {
    expect(cloneWebsiteTool.function.name).toBe(CLONE_WEBSITE_TOOL_NAME);
    expect(CLONE_WEBSITE_TOOL_NAME).toBe("clone_website");
    expect(cloneWebsiteTool.function.parameters.required).toEqual(["url"]);
    expect(cloneWebsiteTool.function.parameters.additionalProperties).toBe(false);
    expect(cloneWebsiteTool.function.description).toContain("git clone");
  });

  it("normalizes the URL and captures it once", async () => {
    const prepare = vi.fn(async () => evidence);
    const result = await runCloneWebsiteTool({ url: "cognixai.in" }, { current: null, directory: ".curator-rea-x", prepare });
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(prepare).toHaveBeenCalledWith("https://cognixai.in/");
    expect(result.url).toBe("https://cognixai.in/");
    expect(result.parts).toBe(evidence);
    expect(result.summary).toBe("Captured reference for cognixai.in");
    expect(JSON.parse(result.output)).toMatchObject({ captured: "https://cognixai.in/", reference: "../.curator-rea-x/.rea/reference" });
  });

  it("reuses the existing reference for the same URL", async () => {
    const prepare = vi.fn(async () => evidence);
    const result = await runCloneWebsiteTool({ url: "https://cognixai.in" }, { current: "https://cognixai.in/", directory: "d", prepare });
    expect(prepare).not.toHaveBeenCalled();
    expect(result.url).toBeUndefined();
    expect(result.output).toContain("Already captured");
  });

  it("rejects a second website in the same build", async () => {
    const prepare = vi.fn(async () => evidence);
    const result = await runCloneWebsiteTool({ url: "example.com" }, { current: "https://cognixai.in/", directory: "d", prepare });
    expect(prepare).not.toHaveBeenCalled();
    expect(result.url).toBeUndefined();
    expect(JSON.parse(result.output).error).toContain("One reference per build");
  });

  it("reports capture failures without a URL and without leaking the server key", async () => {
    vi.stubEnv("CONTEXT_DEV_API_KEY", "sentinel-key");
    try {
      const prepare = vi.fn(async () => { throw new Error("Context.dev failed for sentinel-key"); });
      const result = await runCloneWebsiteTool({ url: "example.com" }, { current: null, directory: "d", prepare });
      expect(result.url).toBeUndefined();
      expect(result.parts).toBeUndefined();
      expect(result.summary).toMatch(/^Needs attention: /);
      expect(result.output).not.toContain("sentinel-key");
      expect(JSON.parse(result.output).advice).toContain("Do not reproduce the capture");
    } finally { vi.unstubAllEnvs(); }
  });

  it("rejects invalid input without capturing", async () => {
    const prepare = vi.fn(async () => evidence);
    for (const input of [{}, { url: "git@github.com:a/b.git" }, { url: "ftp://example.com" }]) {
      const result = await runCloneWebsiteTool(input, { current: null, directory: "d", prepare });
      expect(result.url).toBeUndefined();
      expect(result.summary).toMatch(/^Needs attention: /);
    }
    expect(prepare).not.toHaveBeenCalled();
  });

  it("keeps style-reference requests out of clone mode", () => {
    expect(cloneWebsiteTool.function.description).toContain("styled like or inspired by another site");
    expect(cloneWebsiteTool.function.description).not.toContain("match the look");
  });
});

describe("legacyCloneTarget", () => {
  const prompt = "Hey please clone the landing page of this site - cognixai.in";
  const evidenceMessage = { role: "user" as const, content: [{ type: "text" as const, text: `${CLONE_EVIDENCE_PREFIX} {}` }] };

  it("recovers the URL of an old clone run that already holds captured evidence", () => {
    expect(isCloneEvidence(evidenceMessage)).toBe(true);
    expect(legacyCloneTarget(prompt, [{ role: "user", content: prompt }, evidenceMessage])).toBe("https://cognixai.in/");
    expect(legacyCloneTarget("clone https://example.com/pricing, please", [evidenceMessage])).toBe("https://example.com/pricing");
  });

  it("stays out of clone mode without evidence or without a website address", () => {
    expect(isCloneEvidence({ role: "user", content: prompt })).toBe(false);
    expect(legacyCloneTarget(prompt, [{ role: "user", content: prompt }])).toBeNull();
    expect(legacyCloneTarget("Rebuild the Next.js page, e.g. the hero.", [evidenceMessage])).toBeNull();
  });
});
