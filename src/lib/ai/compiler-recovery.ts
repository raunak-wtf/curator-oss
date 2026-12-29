import type { ParsedDiagnostic } from "./diagnostic-parser";
import { reusableBuild } from "./build-progress";

// A clean build is an attempt for recovery, but must never be served from cache.
export function rootBuildAttempt(command: string, background: boolean) {
  return Boolean(reusableBuild(command.trim().replace(/^rm\s+-rf\s+\.next\s*&&\s*/, ""), background));
}

// Carry only compiler identifiers into checkpoint text, never arbitrary build logs.
export function compilerIssue(diagnostics: ParsedDiagnostic[]) {
  for (const d of diagnostics) {
    if (d.code === "module-not-found") {
      const path = d.message.match(/Can't resolve '((?:@\/|\.\.?\/)[\w./-]{1,100})'/)?.[1];
      if (path) return "The app imports a missing local module (" + path + ").";
    }
    if (d.code === "missing-export") return "A page imports a name that its module does not export.";
  }
  const errors = diagnostics.filter(d => d.category === "typescript" && /^TS\d+$/.test(d.code));
  if (!errors.length) return;
  const fields = new Set<string>();
  for (const error of errors) {
    const field = error.message.match(/^Property '([a-zA-Z_$][\w$]{0,48})' does not exist/)?.[1];
    if (field) fields.add(field);
  }
  if (fields.size) return "Some pages use fields missing from their data types (" + [...fields].slice(0, 5).join(", ") + ").";
  return "TypeScript blocked the build (" + [...new Set(errors.map(d => d.code))].slice(0, 4).join(", ") + ").";
}

export function compilerRecovery(input: {
  issue?: string; used: boolean; changed: boolean; interrupted: boolean; stale: boolean;
}) {
  if (!input.issue || input.used || !input.changed || input.interrupted || input.stale) return null;
  return { runBuild: false, modelTurns: 5, compiler: true };
}

export const compilerRepairPrompt = "Repair the compiler errors now. Inspect the shared definitions and their consumers in one batch. " +
  "Restore missing local modules and correct exports. Run the existing local TypeScript checker with --noEmit to catch errors hidden by bundling failures. " +
  "Align field names, data and types across every affected page and form. Preserve requested behavior. " +
  "Do not suppress checks, use unsafe casts, remove features or repeat a failing build unchanged. " +
  "Patch the affected files together, then run npm run build with finish. Do not add new features.";
