import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

it("keeps worker completion, quality coverage and scenario selection separate", () => {
  const dir = mkdtempSync(join(tmpdir(), "curator-report-"));
  try {
    const file = join(dir, "runs.json");
    writeFileSync(file, JSON.stringify([
      { benchmarkId: "crud-notes", status: "completed" },
      { benchmarkId: "marketing-site", status: "completed", passed: false },
      { benchmarkId: "marketing-site", status: "completed" },
      { benchmarkId: "marketing-site", status: "completed", passed: true },
    ]));
    const report = (id: string) => JSON.parse(execFileSync(process.execPath, [
      "scripts/run-benchmarks.mjs", "--evaluate", file, "--benchmark", id, "--json",
    ], { encoding: "utf8" })).candidate;
    expect(report("marketing-site")).toMatchObject({ runCount: 3, completedCount: 3, assessedCount: 2, passRate: 0.5 });
    expect(report("crud-notes")).toMatchObject({ runCount: 1, assessedCount: 0, passRate: null });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
