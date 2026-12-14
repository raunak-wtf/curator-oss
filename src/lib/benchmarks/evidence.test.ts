import { describe, expect, it } from "vitest";
import { benchmarkPrompt, BENCHMARK_SUITE } from "./suite";
import { assessAttempt } from "./evidence";

describe.each(BENCHMARK_SUITE)("$id", benchmark => {
  const routes = benchmark.requiredRoutes.map(route => ({
    route, status: 200, bodyLength: 128, hasNextErrorOverlay: false, widths: [390,768,1440],
  }));
  const attempt = { id: "run", status: "completed", routeProbes: routes, productionBuilds: 1, inputTokens: 1000, turns: 5 };
  const review = {
    runId: attempt.id, benchmarkId: benchmark.id, reviewer: "fixture", buildPassed: true, browserErrors: 0,
    serverErrors: 0, routes, overflowViewports: [], missingAltCount: 0, unlabeledIconButtons: 0,
    interactions: Object.fromEntries(benchmark.expectedInteractions.map(action => [action, true])),
    cloudResources: {hasDatabaseTables: true, hasAuthRoutes: true, hasStorageBucket: true, hasEmailAdapter: false},
    referenceMatched: true, existingPagesPreserved: true,
  };
  it("discloses the complete contract to the generator", () => {
    for (const item of [...benchmark.requiredRoutes, ...benchmark.expectedInteractions]) {
      expect(benchmarkPrompt(benchmark)).toContain(item);
    }
  });
  it("does not infer a quality pass from successful routes or unrelated evidence", () => {
    expect(assessAttempt(benchmark, attempt).passed).toBeNull();
    expect(assessAttempt(benchmark, attempt, {...review, runId: "other"}).passed).toBeNull();
    expect(assessAttempt(benchmark, attempt, {...review, interactions: {}}).passed).toBeNull();
    expect(assessAttempt(benchmark, attempt, {...review, routes: routes.map(r => ({...r, widths: [390]}))}).passed).toBeNull();
  });
  it("requires each expected interaction to pass", () => {
    expect(assessAttempt(benchmark, attempt, review).passed).toBe(true);
    for (const action of benchmark.expectedInteractions) {
      expect(assessAttempt(benchmark, attempt, {...review, interactions: {...review.interactions, [action]: false}}).passed).toBe(false);
    }
    expect(assessAttempt(benchmark, {...attempt, status:"checkpoint"}, review).passed).toBe(false);
    expect(assessAttempt(benchmark, {...attempt, productionBuilds:0}, review).passed).toBe(false);
  });
});
