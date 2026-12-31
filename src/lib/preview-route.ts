const PREVIEW_GRANT_QUERY_PARAM = "__cognix_preview_grant";

/**
 * Normalizes a user-typed or bridge-reported in-app preview route to a safe same-origin
 * relative path (e.g. "checkout" -> "/checkout"), stripping any preview grant token and
 * rejecting external origins, protocol-relative URLs, backslashes, and control characters.
 */
export function normalizePreviewRoute(raw: string | null | undefined): string {
  if (!raw || typeof raw !== "string") return "/";
  const trimmed = raw.trim().slice(0, 500);
  if (!trimmed) return "/";
  if (
    trimmed.startsWith("//") ||
    trimmed.includes("\\") ||
    /[\u0000-\u001f\u007f]/.test(trimmed) ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)
  ) {
    return "/";
  }
  const candidate = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  if (candidate.startsWith("//")) return "/";
  try {
    const parsed = new URL(candidate, "https://preview.invalid");
    if (parsed.origin !== "https://preview.invalid") return "/";
    parsed.searchParams.delete(PREVIEW_GRANT_QUERY_PARAM);
    const search = parsed.searchParams.toString();
    return `${parsed.pathname}${search ? `?${search}` : ""}`;
  } catch {
    return "/";
  }
}

/**
 * Applies a normalized relative route onto a preview iframe URL while preserving any
 * owner preview grant query parameter present on the base frame URL.
 */
export function buildPreviewFrameSrc(baseFrameUrl: string, route: string): string {
  const safeRoute = normalizePreviewRoute(route);
  try {
    const base = new URL(baseFrameUrl);
    const grant = base.searchParams.get(PREVIEW_GRANT_QUERY_PARAM);
    const target = new URL(safeRoute, base.origin);
    if (target.origin !== base.origin) return baseFrameUrl;
    if (grant) target.searchParams.set(PREVIEW_GRANT_QUERY_PARAM, grant);
    target.hash = "";
    return target.toString();
  } catch {
    return baseFrameUrl;
  }
}

/**
 * Builds a clean, shareable preview URL for the active route without any owner grant token.
 */
export function buildPreviewShareableUrl(basePreviewUrl: string, route: string): string {
  const safeRoute = normalizePreviewRoute(route);
  try {
    const base = new URL(basePreviewUrl);
    const target = new URL(safeRoute, base.origin);
    if (target.origin !== base.origin) return basePreviewUrl;
    target.searchParams.delete(PREVIEW_GRANT_QUERY_PARAM);
    target.hash = "";
    return target.toString();
  } catch {
    return basePreviewUrl;
  }
}
