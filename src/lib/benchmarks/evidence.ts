import { z } from "zod";
import { evaluateBenchmarkRun, judgeRouteProbes, type RouteProbe } from "./judges";
import type { BenchmarkDefinition } from "./suite";

const count = z.number().int().nonnegative();
const evidenceSchema = z.object({
  runId: z.string().min(1),
  benchmarkId: z.string().min(1),
  reviewer: z.string().trim().min(1),
  buildPassed: z.boolean(),
  serverErrors: count,
  browserErrors: count,
  routes: z.array(z.object({
    route: z.string(),
    status: count,
    bodyLength: count,
    hasNextErrorOverlay: z.boolean(),
    widths: z.array(count),
  })),
  overflowViewports: z.array(z.string()),
  missingAltCount: count,
  unlabeledIconButtons: count,
  interactions: z.record(z.string(), z.boolean()),
  cloudResources: z.object({
    hasDatabaseTables: z.boolean(), hasAuthRoutes: z.boolean(),
    hasStorageBucket: z.boolean(), hasEmailAdapter: z.boolean(),
  }),
  referenceMatched: z.boolean().optional(),
  existingPagesPreserved: z.boolean().optional(),
});

type Attempt = {
  id: string;
  status: string;
  productionBuilds: number;
  turns: number;
  inputTokens: number;
  routeProbes: RouteProbe[];
};

/** Only explicit, run-specific review evidence can turn a successful build into a quality pass. */
export function assessAttempt(benchmark: BenchmarkDefinition, attempt: Attempt, raw?: unknown) {
  const routeCheck = judgeRouteProbes(benchmark.requiredRoutes, attempt.routeProbes);
  const failures = [...routeCheck.failures];
  if (attempt.status !== "completed") failures.push("Run status " + attempt.status);
  if (attempt.productionBuilds < 1) failures.push("No production build recorded");
  const missing: string[] = [];
  const evidence = evidenceSchema.safeParse(raw);
  if (!evidence.success || evidence.data.runId !== attempt.id || evidence.data.benchmarkId !== benchmark.id) {
    missing.push("Matching review with build, runtime, browser, interaction and cloud evidence");
    return { passed: failures.length ? false : null, failures, missing };
  }
  const review = evidence.data;
  for (const path of benchmark.requiredRoutes) {
    const routes = review.routes.filter(r => r.route === path);
    if (routes.length !== 1 || ![390, 768, 1440].every(width => routes[0].widths.includes(width))) {
      missing.push("Three viewport checks for " + path);
    }
  }
  for (const action of benchmark.expectedInteractions) {
    if (review.interactions[action] === undefined) missing.push(action);
    else if (!review.interactions[action]) failures.push(action);
  }
  if (benchmark.id === "screenshot-reconstruction") {
    if (review.referenceMatched === undefined) missing.push("Reference comparison");
    else if (!review.referenceMatched) failures.push("Reference mismatch");
  }
  if (benchmark.id === "existing-project-edit") {
    if (review.existingPagesPreserved === undefined) missing.push("Existing page comparison");
    else if (!review.existingPagesPreserved) failures.push("Existing pages regressed");
  }
  if (missing.length) return { passed: failures.length ? false : null, failures, missing };
  const result = evaluateBenchmarkRun(benchmark, {
    ...attempt, ...review, routeProbes: review.routes, primaryInteractionPassed: benchmark.expectedInteractions.every(action => review.interactions[action]),
  });
  failures.push(...result.failures);
  return { passed: failures.length === 0, failures, missing };
}
