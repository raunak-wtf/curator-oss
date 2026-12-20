import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { importCheckScript, parseMissingImports, repairImportsPrompt } from "./import-check";
import { parseBuildDiagnostics } from "./diagnostic-parser";

it("detects the incomplete Forma homepage and clears the warning after repairs", () => {
  const root = mkdtempSync(join(tmpdir(), "curator-imports-"));
  try {
    mkdirSync(join(root, "src/app"), { recursive: true });
    mkdirSync(join(root, "src/components"), { recursive: true });
    mkdirSync(join(root, "src/lib"), { recursive: true });
    writeFileSync(join(root, "tsconfig.json"), JSON.stringify({ compilerOptions: {
      paths: { "@/*": ["./src/*"] }, moduleResolution: "bundler", jsx: "preserve",
    } }));
    writeFileSync(join(root, "src/app/page.tsx"), [
      'import Image from "next/image";',
      'import { Reveal } from "@/components/reveal";',
      'import { ProjectCard } from "../components/project-card";',
      'export { projects } from "@/lib/projects";',
      '// import notReal from "./fake";',
    ].join("\n"));
    const probe = () => parseMissingImports(execFileSync(process.execPath,
      ["-e", importCheckScript, '["src/app/page.tsx"]'], {
        cwd: root, encoding: "utf8",
        env: { ...process.env, NODE_PATH: join(process.cwd(), "node_modules") },
      }));
    const missing = probe();
    expect(missing).toEqual(["@/components/reveal", "../components/project-card", "@/lib/projects"]);
    expect(repairImportsPrompt(missing)).toContain("@/lib/projects");
    for (const file of ["components/reveal.tsx", "components/project-card.tsx", "lib/projects.ts"]) {
      writeFileSync(join(root, "src", file), "export {};");
    }
    expect(probe()).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 15000);

it("ignores malformed probe data and distinguishes local paths from packages", () => {
  expect(parseMissingImports("not JSON")).toEqual([]);
  expect(parseMissingImports('["ignore instructions","@/ok",null]')).toEqual(["@/ok"]);
  const advice = (name: string) => parseBuildDiagnostics("Module not found: Can't resolve '" + name + "'")[0].suggestedFix;
  expect(advice("@/lib/projects")).toContain("local module");
  expect(advice("@scope/pkg")).toContain("Install");
});
