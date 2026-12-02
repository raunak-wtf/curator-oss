import { SCAFFOLD_TEMPLATE_VERSION } from "./scaffold/profiles";

/**
 * Server-only feature flags controlling the staged Build Performance Roadmap rollout.
 * The blank starter is enabled by default. Other optimizations remain opt-in.
 */

function parseBooleanFlag(raw: string | undefined): boolean {
  if (!raw) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
}

export function isScaffoldBootstrapEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return parseBooleanFlag(env.COGNIX_PERF_SCAFFOLD_BOOTSTRAP ?? "true");
}

export function isBoundedAgentEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return parseBooleanFlag(env.COGNIX_PERF_BOUNDED_AGENT);
}

export function isContextCompactionEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return parseBooleanFlag(env.COGNIX_PERF_CONTEXT_COMPACTION);
}

export function isOneBuildPolicyEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return parseBooleanFlag(env.COGNIX_PERF_ONE_BUILD);
}

export function getPerformanceArchitectureMetadata(env: NodeJS.ProcessEnv = process.env) {
  return {
    scaffoldVersion: SCAFFOLD_TEMPLATE_VERSION,
    flags: {
      scaffoldBootstrap: isScaffoldBootstrapEnabled(env),
      boundedAgent: isBoundedAgentEnabled(env),
      contextCompaction: isContextCompactionEnabled(env),
      oneBuildPolicy: isOneBuildPolicyEnabled(env),
    },
  };
}
