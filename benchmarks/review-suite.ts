import { readFileSync } from "node:fs";
import { z } from "zod";
import { BENCHMARK_SUITE } from "../src/lib/benchmarks/suite";
import { assessAttempt } from "../src/lib/benchmarks/evidence";

const count = z.number().int().nonnegative();
const run = z.object({
  id: z.string().min(1), benchmarkId: z.string(), status: z.string(),
  productionBuilds: count, inputTokens: count, turns: count, totalDurationMs: count,
  routeProbes: z.array(z.object({
    route: z.string(), status: count, bodyLength: count, hasNextErrorOverlay: z.boolean(),
  })),
});
const args = process.argv.slice(2);
if (!args.length) throw Error("Pass one or more run exports and optionally --reviews reviews.json");
const flag = args.indexOf("--reviews");
const load = (file: string) => JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
const reviews = flag === -1 ? {} : z.record(z.string(), z.unknown()).parse(load(args.splice(flag, 2)[1]));
const attempts = args.flatMap(file => z.object({recentRuns: z.array(run)}).parse(load(file)).recentRuns);
const ids = new Set<string>();
for (const attempt of attempts) {
  if (ids.has(attempt.id)) throw Error("Duplicate run ID " + attempt.id);
  if (!BENCHMARK_SUITE.some(b => b.id === attempt.benchmarkId)) throw Error("Unknown scenario " + attempt.benchmarkId);
  ids.add(attempt.id);
}
const scenarios = BENCHMARK_SUITE.map(benchmark => {
  const runs = attempts.filter(a => a.benchmarkId === benchmark.id).map(attempt => ({
    ...attempt, ...assessAttempt(benchmark, attempt, reviews[attempt.id]),
  }));
  return {
    benchmarkId: benchmark.id,
    status: !runs.length ? "no_runs" : runs.some(r => r.passed === false) ? "failed"
      : runs.every(r => r.passed) ? "passed" : "unassessed",
    runs,
  };
});
console.log(JSON.stringify({ scenarios }, null, 2));
if (!scenarios.every(s => s.status === "passed")) process.exitCode = 1;
