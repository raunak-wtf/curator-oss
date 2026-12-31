import { expect, it } from "vitest";
import { compilerIssue, compilerRecovery, rootBuildAttempt, rootBuildResult } from "./compiler-recovery";

it("recognizes the clean root build from the failed travel run", () => {
  expect(rootBuildAttempt("rm -rf .next && npm run build", false)).toBe(true);
  expect(rootBuildAttempt("npm run build", false)).toBe(true);
  expect(rootBuildAttempt("cd demo && npm run build", false)).toBe(false);
  expect(rootBuildAttempt("npm run build || true", false)).toBe(false);
  expect(rootBuildAttempt("npm run build", true)).toBe(false);
});
import { parseBuildDiagnostics } from "./diagnostic-parser";

it("only credits the foreground root build's own exit code", () => {
  for (const command of ["npm run build || true", "npm run build | tail -5", "cd sub && npm run build", "npm run build && echo OK"]) {
    expect(rootBuildResult(command, 0, {})).toEqual({ attempted: false, passed: false });
  }
  for (const options of [{ background: true }, { directory: "other" }, { cwd: "other" }]) {
    expect(rootBuildResult("npm run build", 0, options)).toEqual({ attempted: false, passed: false });
  }
  for (const exit of [1, null]) {
    expect(rootBuildResult("npm run build", exit, {})).toEqual({ attempted: true, passed: false });
  }
  expect(rootBuildResult("rm -rf .next && npm run build", 0, { directory: "." })).toEqual({ attempted: true, passed: true });
});

it("keeps distinct missing fields on one line and removes duplicates", () => {
  const error = (column: number, field: string) =>
    `src/app/journeys/page.tsx(19,${column}): error TS2339: Property '${field}' does not exist on type 'TravelPackage'.`;
  const diagnostics = parseBuildDiagnostics([error(148, "months"), error(180, "maxGuests"),
    error(180, "maxGuests"), error(200, "landscape")].join("\r\n"));
  expect(diagnostics).toHaveLength(3);
  expect(compilerIssue(diagnostics)).toContain("months, maxGuests, landscape");
});

it("keeps arbitrary provider and compiler text out of the checkpoint", () => {
  expect(compilerIssue(parseBuildDiagnostics("src/x.ts(1,1): error TS1234: private log"))).toBe("TypeScript blocked the build (TS1234).");
  expect(compilerIssue([])).toBeUndefined();
});

it("recovers from Turbopack errors that stop compilation before type checking", () => {
  const missing = "Error: Module not found: Can't resolve '@/components/journey-filters'";
  expect(compilerIssue(parseBuildDiagnostics(missing))).toContain("@/components/journey-filters");
  expect(compilerIssue(parseBuildDiagnostics("Export submitContact doesn't exist in target module"))).toContain("does not export");
  expect(compilerIssue(parseBuildDiagnostics("Module not found: Can't resolve 'external-lib'"))).toBeUndefined();
});

it("reserves one compiler window only for failed builds of current work", () => {
  const input = { issue: "TS2339", used: false, changed: true, interrupted: false, stale: false };
  expect(compilerRecovery(input)).toMatchObject({ modelTurns: 5, runBuild: false });
  for (const override of [{ used: true }, { changed: false }, { interrupted: true }, { stale: true }, { issue: undefined }]) {
    expect(compilerRecovery({ ...input, ...override })).toBeNull();
  }
});
