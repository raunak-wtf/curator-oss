import { SCAFFOLD_TEMPLATE_VERSION } from "./scaffold/profiles";

/**
 * Server-only feature flags controlling the Build Performance Roadmap optimizations.
 * All four validated optimizations default to `true` and can be disabled individually via
 * server env (`"false"`, `"0"`, `"off"`) for instant rollback.
 */

function parseBooleanFlag(raw: string | undefined): boolean {
  if (!raw) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
}

export const DEFAULT_BUILD_TIME_BUDGET_MS = 270_000; // 4m 30s loop ceiling → ≤ 4–5 min end-to-end V1 build

export type FlagEnv = Record<string, string | undefined>;

export function isScaffoldBootstrapEnabled(env: FlagEnv = process.env): boolean {
  return parseBooleanFlag(env.COGNIX_PERF_SCAFFOLD_BOOTSTRAP ?? "true");
}

export function isBoundedAgentEnabled(env: FlagEnv = process.env): boolean {
  return parseBooleanFlag(env.COGNIX_PERF_BOUNDED_AGENT ?? "true");
}

export function isContextCompactionEnabled(env: FlagEnv = process.env): boolean {
  return parseBooleanFlag(env.COGNIX_PERF_CONTEXT_COMPACTION ?? "true");
}

export function isOneBuildPolicyEnabled(env: FlagEnv = process.env): boolean {
  return parseBooleanFlag(env.COGNIX_PERF_ONE_BUILD ?? "true");
}

export function getBuildTimeBudgetMs(env: FlagEnv = process.env): number {
  const raw = env.COGNIX_BUILD_TIME_BUDGET_MS?.trim();
  if (!raw) return DEFAULT_BUILD_TIME_BUDGET_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_BUILD_TIME_BUDGET_MS;
  return Math.max(90_000, Math.min(600_000, Math.trunc(parsed)));
}

export const DEFAULT_MODEL_TPM_SOFT_LIMIT = 170_000;

/**
 * Soft prompt-token budget per minute shared by every run in one process. 0 disables pacing.
 * The window is per process, so divide the provider's per-key limit across workers and the web server.
 */
export function getModelTokensPerMinuteLimit(env: FlagEnv = process.env): number {
  const raw = env.COGNIX_MODEL_TPM_SOFT_LIMIT?.trim().toLowerCase();
  if (!raw) return DEFAULT_MODEL_TPM_SOFT_LIMIT;
  if (raw === "0" || raw === "off" || raw === "false") return 0;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_MODEL_TPM_SOFT_LIMIT;
  return Math.max(10_000, Math.min(2_000_000, Math.trunc(parsed)));
}

export function getPerformanceArchitectureMetadata(env: FlagEnv = process.env) {
  return {
    scaffoldVersion: SCAFFOLD_TEMPLATE_VERSION,
    buildTimeBudgetMs: getBuildTimeBudgetMs(env),
    modelTokensPerMinuteLimit: getModelTokensPerMinuteLimit(env),
    flags: {
      scaffoldBootstrap: isScaffoldBootstrapEnabled(env),
      boundedAgent: isBoundedAgentEnabled(env),
      contextCompaction: isContextCompactionEnabled(env),
      oneBuildPolicy: isOneBuildPolicyEnabled(env),
    },
  };
}
