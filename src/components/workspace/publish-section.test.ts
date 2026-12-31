import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { runPublishCheck } from "@/lib/publish-check";
import { confirmedPublicationUrl, publishRepairPrompt } from "@/lib/publish-state";
import type { Project, ProjectFile } from "@/lib/types";
import { PublishSection } from "./publish-section";

const live = {
  id: "app", sandboxId: "box", publishSlug: "live-app", publishedAt: "2026-01-01T00:00:00Z",
} as Project;

describe("publication recovery", () => {
  it("focuses repairs on blockers with file and line context, without disclosing the value", () => {
    const secret = "example-secret-value";
    const report = runPublishCheck([{
      path: "app/page.tsx", content: `// Example\nconst token = "${secret}";`,
    } as ProjectFile], { secretValues: [secret] });
    const prompt = publishRepairPrompt([...report.seoIssues, ...report.securityIssues]);
    expect(prompt).toContain("app/page.tsx:2");
    expect(prompt).not.toContain(secret);
    expect(prompt).not.toContain(report.seoIssues[0].title);
    expect(publishRepairPrompt(report.seoIssues)).toContain(report.seoIssues[0].title);
  });

  it("keeps the confirmed link through a pending or failed rename", () => {
    const candidate = "https://builder.test/publish/new-app";
    expect(confirmedPublicationUrl(live, candidate)).toBe("https://builder.test/publish/live-app");
    expect(confirmedPublicationUrl(live, "https://new-app.apps.test", ".apps.test")).toBe("https://live-app.apps.test");
    expect(confirmedPublicationUrl({ ...live, publishedAt: null }, candidate)).toBe("");
    expect(confirmedPublicationUrl({ ...live, publishSlug: "new-app" }, candidate)).toBe(candidate);
  });

  it("keeps a failed release distinct from success and disables submit until checks finish", () => {
    const html = renderToStaticMarkup(createElement(PublishSection, {
      project: { ...live, status: "error" }, slug: "new-app", publishedUrl: "/publish/live-app",
      publishBaseLabel: "/publish/", canPublish: true, isPublishing: false, isBuilding: false,
      hasUnpublishedChanges: false, focusRequest: 0, onSlugChange() {}, onPublish() {}, onUnpublish() {},
    }));
    expect(html).toContain("Last published version");
    expect(html).not.toContain("up to date");
    expect(html).toContain('href="/publish/live-app"');
    expect(html).toMatch(/<button type="submit" disabled/);
    expect(html).toContain("Checking saved files");
  });
});
