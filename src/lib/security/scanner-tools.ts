import { z } from "zod";
import { readProjectSnapshot } from "../daytona";
import type { Project } from "../types";
import { buildAttackSurfaceMap } from "./attack-surface";
import { auditDependenciesWithOsv, extractDependenciesFromManifests } from "./dependency-audit";
import { scanFilesWithStaticRules, type SecurityRuleCategory } from "./static-rules";

export const SECURITY_SCANNER_TOOL_NAMES = [
  "security_map_attack_surface",
  "security_static_scan",
  "security_audit_dependencies",
  "security_trace_dataflow",
] as const;

export type SecurityScannerToolName = (typeof SECURITY_SCANNER_TOOL_NAMES)[number];

export function isSecurityScannerTool(name: string): name is SecurityScannerToolName {
  return (SECURITY_SCANNER_TOOL_NAMES as readonly string[]).includes(name);
}

const RULE_CATEGORIES = ["secrets", "injection", "auth", "web", "crypto", "iac", "ai"] as const;

export const securityScannerTools = [
  {
    type: "function" as const,
    function: {
      name: "security_map_attack_surface",
      description:
        "Build a complete repository intelligence and trust-boundary map in one fast read-only pass: languages, manifests, API routes & Server Actions (with auth/validation guard detection), unauthenticated route candidates, auth/middleware files, data stores, outbound network callers, upload/FS handlers, and IaC/CI files. Always excludes .env* files.",
      parameters: {
        type: "object",
        properties: {
          directory: {
            type: "string",
            description: "Optional project-relative subdirectory to scope the map (defaults to the entire repository).",
          },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "security_static_scan",
      description:
        "Run Cognix's deterministic multi-language SAST, masked secret scanner, auth/web boundary checker, crypto checker, and IaC/CI/CD scanner across the repository. Returns line-accurate findings with CWE IDs and masked snippets. Always excludes .env* files and never executes repository code.",
      parameters: {
        type: "object",
        properties: {
          directory: {
            type: "string",
            description: "Optional project-relative subdirectory to narrow the scan.",
          },
          categories: {
            type: "array",
            items: { type: "string", enum: [...RULE_CATEGORIES] },
            description: "Optional subset of rule categories to scan (defaults to all categories).",
          },
          maxFindings: {
            type: "integer",
            minimum: 1,
            maximum: 300,
            description: "Maximum findings to return (default 120).",
          },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "security_audit_dependencies",
      description:
        "Parse package.json, package-lock.json, requirements.txt, and go.mod without running package managers or installing anything, query the live OSV.dev vulnerability database for exact-version CVEs/GHSAs and fixed versions, and check whether each vulnerable package is directly imported and reachable in application source.",
      parameters: {
        type: "object",
        properties: {
          maxPackages: {
            type: "integer",
            minimum: 1,
            maximum: 400,
            description: "Maximum packages to check against OSV.dev (direct dependencies are prioritized first; default 250).",
          },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "security_trace_dataflow",
      description:
        "Trace a specific symbol, function, route helper, or sink across the repository in one read-only call, grouping definitions, imports, and call sites with surrounding lines so you can verify or refute exploit paths and check sibling routes quickly.",
      parameters: {
        type: "object",
        properties: {
          symbol: {
            type: "string",
            description: "Exact identifier, route path, or sink name to trace (e.g. 'deletePost', 'sql.raw', 'getViewer').",
          },
          directory: {
            type: "string",
            description: "Optional project-relative subdirectory to narrow the trace.",
          },
          maxMatches: {
            type: "integer",
            minimum: 1,
            maximum: 80,
            description: "Maximum reference sites to return (default 40).",
          },
        },
        required: ["symbol"],
        additionalProperties: false,
      },
    },
  },
];

type TextRepoFile = { path: string; content: string };

const MAX_TEXT_FILE_BYTES = 512 * 1024;

function filterDirectory(files: TextRepoFile[], directory?: string): TextRepoFile[] {
  if (!directory) return files;
  const prefix = directory.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
  if (!prefix || prefix === ".") return files;
  return files.filter((file) => file.path === prefix || file.path.startsWith(`${prefix}/`));
}

/** Pure dataflow tracer exposed for unit testing and sandbox execution. */
export function traceSymbolAcrossFiles(
  files: ReadonlyArray<TextRepoFile>,
  symbol: string,
  maxMatches = 40,
) {
  const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`(?:^|[^A-Za-z0-9_$])${escaped}(?=$|[^A-Za-z0-9_$])`);
  const defPattern = new RegExp(`\\b(?:export\\s+)?(?:async\\s+)?(?:function|const|let|var|class|def|func)\\s+${escaped}\\b`);
  const importPattern = new RegExp(`\\b(?:import|from|require)\\b.*${escaped}`);

  const definitions: Array<{ file: string; line: number; snippet: string }> = [];
  const imports: Array<{ file: string; line: number; snippet: string }> = [];
  const references: Array<{ file: string; line: number; context: string }> = [];

  for (const file of files) {
    const base = file.path.split("/").at(-1) ?? file.path;
    if (base.startsWith(".env")) continue;
    if (!file.content.includes(symbol)) continue;
    const lines = file.content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (!pattern.test(line)) continue;
      if (defPattern.test(line)) {
        definitions.push({ file: file.path, line: i + 1, snippet: line.trim().slice(0, 200) });
      } else if (importPattern.test(line)) {
        imports.push({ file: file.path, line: i + 1, snippet: line.trim().slice(0, 200) });
      } else if (references.length < maxMatches) {
        const start = Math.max(0, i - 1);
        const end = Math.min(lines.length - 1, i + 1);
        const context = lines
          .slice(start, end + 1)
          .map((l, idx) => `${start + idx + 1}: ${l.slice(0, 180)}`)
          .join("\n");
        references.push({ file: file.path, line: i + 1, context });
      }
    }
  }

  return {
    symbol,
    definitionCount: definitions.length,
    importCount: imports.length,
    referenceCount: references.length,
    definitions: definitions.slice(0, 20),
    imports: imports.slice(0, 25),
    references,
  };
}

export async function loadSecurityRepoFiles(project: Project): Promise<TextRepoFile[]> {
  const snapshot = await readProjectSnapshot(project);
  if (!snapshot) return [];
  const files: TextRepoFile[] = [];
  for (const entry of snapshot.files) {
    if (entry.content.length > MAX_TEXT_FILE_BYTES) continue;
    if (entry.content.includes(0)) continue;
    files.push({ path: entry.path, content: entry.content.toString("utf8") });
  }
  return files;
}

const mapSchema = z.object({ directory: z.string().max(300).optional() });
const staticSchema = z.object({
  directory: z.string().max(300).optional(),
  categories: z.array(z.enum(RULE_CATEGORIES)).optional(),
  maxFindings: z.number().int().min(1).max(300).optional(),
});
const depsSchema = z.object({ maxPackages: z.number().int().min(1).max(400).optional() });
const traceSchema = z.object({
  symbol: z.string().trim().min(2).max(160),
  directory: z.string().max(300).optional(),
  maxMatches: z.number().int().min(1).max(80).optional(),
});

export async function executeSecurityScannerTool(
  project: Project,
  name: SecurityScannerToolName,
  rawInput: unknown,
  cachedFiles?: TextRepoFile[],
): Promise<{ output: string; summary: string; files: TextRepoFile[] }> {
  const files = cachedFiles ?? (await loadSecurityRepoFiles(project));

  if (name === "security_map_attack_surface") {
    const input = mapSchema.parse(rawInput ?? {});
    const scoped = filterDirectory(files, input.directory);
    const map = buildAttackSurfaceMap(scoped);
    return {
      files,
      output: JSON.stringify(map),
      summary: `Mapped ${map.totalFilesIndexed} files, ${map.entryPoints.length} entry points (${map.unauthenticatedCandidates.length} unauthenticated candidates)`,
    };
  }

  if (name === "security_static_scan") {
    const input = staticSchema.parse(rawInput ?? {});
    const scoped = filterDirectory(files, input.directory);
    const result = scanFilesWithStaticRules(scoped, {
      categories: input.categories as SecurityRuleCategory[] | undefined,
      maxFindings: input.maxFindings ?? 120,
    });
    const bySeverity = {
      critical: result.findings.filter((f) => f.severity === "critical").length,
      high: result.findings.filter((f) => f.severity === "high").length,
      medium: result.findings.filter((f) => f.severity === "medium").length,
      low: result.findings.filter((f) => f.severity === "low").length,
    };
    return {
      files,
      output: JSON.stringify({ ...result, bySeverity }),
      summary: `Static scan: ${result.findings.length} hits (${bySeverity.critical}C/${bySeverity.high}H/${bySeverity.medium}M/${bySeverity.low}L) across ${result.filesScanned} files`,
    };
  }

  if (name === "security_audit_dependencies") {
    const input = depsSchema.parse(rawInput ?? {});
    const deps = extractDependenciesFromManifests(files);
    const audit = await auditDependenciesWithOsv(deps, files, { maxPackages: input.maxPackages ?? 250 });
    const reachableCount = audit.advisories.filter((a) => a.reachableInSource).length;
    return {
      files,
      output: JSON.stringify({
        totalExtracted: deps.length,
        ...audit,
        reachableAdvisoryCount: reachableCount,
      }),
      summary: `Audited ${audit.checkedCount} packages: ${audit.advisories.length} advisories (${reachableCount} directly imported)`,
    };
  }

  const input = traceSchema.parse(rawInput ?? {});
  const scoped = filterDirectory(files, input.directory);
  const trace = traceSymbolAcrossFiles(scoped, input.symbol, input.maxMatches ?? 40);
  return {
    files,
    output: JSON.stringify(trace),
    summary: `Traced "${input.symbol}": ${trace.definitionCount} defs, ${trace.importCount} imports, ${trace.referenceCount} refs`,
  };
}
