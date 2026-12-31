import type { Project, PublishCheckIssue, PublishCheckReport } from "./types";

export function publishCheckBlockReason(report: PublishCheckReport) {
  if (report.checkedFileCount === 0) return "No saved app source found. Build or save your app, then run the checks again.";
  if (!report.readyToPublish) return "Fix the critical security findings and run the checks again before publishing.";
  return null;
}

/** Keep the first repair focused on blockers. Optional cleanup is a separate choice. */
export function publishRepairPrompt(issues: PublishCheckIssue[]) {
  const critical = issues.filter(issue => issue.severity === "critical");
  const scope = critical.length ? "critical security" : "security and SEO";
  const items = (critical.length ? critical : issues).map(issue => {
    const location = issue.file ? ` (${issue.file}${issue.line ? `:${issue.line}` : ""})` : "";
    return `- ${issue.title}${location} — ${issue.fixHint}`;
  });
  return [
    `Fix these ${scope} findings in the saved app source. Preserve unrelated behavior and design.`,
    "Keep all secret values out of the response and client code. Verify the changes before I publish.",
    "",
    ...items,
  ].join("\n");
}

/** The URL returned by a queued rename is only a candidate until the project records the new slug. */
export function confirmedPublicationUrl(
  project: Pick<Project, "publishedAt" | "publishSlug">,
  candidateUrl: string,
  domainSuffix?: string,
) {
  if (!project.publishedAt || !project.publishSlug) return "";
  if (domainSuffix) return `https://${project.publishSlug}${domainSuffix}`;
  const path = `/publish/${project.publishSlug}`;
  return /^https?:\/\//.test(candidateUrl) ? new URL(path, candidateUrl).href : path;
}
