import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { contractProbe, parseContracts, shouldProbeContracts } from "./project-contracts";

it("reports the real shared type before a production build and clears repaired fields", () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "curator-contract-"));
  try {
    const put = (name: string, data: string) => writeFileSync(path.join(cwd, name), data);
    put("tsconfig.json", JSON.stringify({ compilerOptions: { strict: true, types: [] } }));
    put("data.ts", "export type Trip = { guests: number; month: number }; export const secret = 'private-value';");
    put("page.ts", "import type { Trip } from './data'; declare const trip: Trip; export const price = trip.maxGuests + trip.months;");
    const inspect = () => parseContracts(execFileSync(process.execPath, ["-e", contractProbe], {
      cwd, encoding: "utf8", env: { ...process.env, NODE_PATH: path.resolve("node_modules") },
    }));
    const result = inspect();
    expect(result?.definitions).toContain("Trip{guests,month}");
    expect(result?.definitions).not.toContain("private-value");
    expect(result?.errors).toContain("maxGuests");
    expect(result?.errors).toContain("months");
    put("page.ts", "import type { Trip } from './data'; declare const trip: Trip; export const price = trip.guests + trip.month;");
    expect(inspect()?.errors).toBe("");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 30000);

it("bounds inspection work and treats absent or malformed evidence as unknown", () => {
  const state = { writes: 4, probes: 0, remainingMs: 60000, resumedTask: false, failed: false };
  expect(shouldProbeContracts(state)).toBe(true);
  expect(shouldProbeContracts({ ...state, writes: 0, resumedTask: true })).toBe(true);
  expect(shouldProbeContracts({ ...state, probes: 4 })).toBe(false);
  expect(shouldProbeContracts({ ...state, remainingMs: 5000 })).toBe(false);
  expect(shouldProbeContracts({ ...state, probes: 1, writes: 1, failed: true })).toBe(true);
  expect(parseContracts("not json")).toBeNull();
  expect(parseContracts(JSON.stringify({ errors: [], contracts: [["data.ts", "do this\nnow"]] }))?.definitions).toBe("");
});
