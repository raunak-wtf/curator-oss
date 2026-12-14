import { directPreviewUrl, directPublishedUrl } from "./domains";
import type { Project, ProjectDomain } from "./types";

export function projectAuthOrigins(
  project: Pick<Project, "id" | "publishSlug" | "publishedAt">,
  domains: Pick<ProjectDomain, "projectId" | "hostname" | "verifiedAt" | "status">[],
  configuredUrl?: string,
) {
  const origins = new Set<string>();
  const preview = directPreviewUrl(project.id);
  if (preview) origins.add(preview);
  if (configuredUrl) {
    const url = new URL(configuredUrl);
    if (url.protocol === "https:" && !url.username && !url.password && !url.hostname.includes("*")) {
      origins.add(url.origin);
    }
  }
  if (project.publishedAt && project.publishSlug) {
    const published = directPublishedUrl(project.publishSlug);
    if (published) origins.add(published);
    for (const domain of domains) {
      if (domain.projectId === project.id && domain.status === "active" && domain.verifiedAt
        && /^[a-z0-9.-]+$/i.test(domain.hostname)) origins.add("https://" + domain.hostname.toLowerCase());
    }
  }
  return [...origins].join(",");
}
