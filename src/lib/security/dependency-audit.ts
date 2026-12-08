export type DependencyRecord = {
  ecosystem: "npm" | "PyPI" | "Go" | "crates.io";
  name: string;
  version: string;
  sourceFile: string;
  isDirect: boolean;
};

export type DependencyAdvisory = {
  packageName: string;
  ecosystem: DependencyRecord["ecosystem"];
  installedVersion: string;
  sourceFile: string;
  isDirect: boolean;
  reachableInSource: boolean;
  importedIn: string[];
  advisoryIds: string[];
  summary: string;
  severity: string;
  fixedVersion: string | null;
};

function cleanSemver(raw: string): string | null {
  const cleaned = raw.trim().replace(/^[~^=<>v]+/, "").split(/\s+/)[0] ?? "";
  return /^[0-9]+\.[0-9]+/.test(cleaned) ? cleaned : null;
}

/** Parses direct and locked dependencies from common manifests without executing any package manager. */
export function extractDependenciesFromManifests(
  files: ReadonlyArray<{ path: string; content: string }>,
): DependencyRecord[] {
  const records = new Map<string, DependencyRecord>();
  const directNpmNames = new Set<string>();

  for (const file of files) {
    const normalized = file.path.replaceAll("\\", "/").replace(/^\/+/, "");
    const base = normalized.split("/").at(-1) ?? normalized;

    if (base === "package.json") {
      try {
        const pkg = JSON.parse(file.content) as {
          dependencies?: Record<string, string>;
          devDependencies?: Record<string, string>;
        };
        for (const [name, rawVer] of Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })) {
          directNpmNames.add(name);
          const version = cleanSemver(String(rawVer ?? ""));
          if (!version) continue;
          const key = `npm:${name}@${version}`;
          if (!records.has(key)) {
            records.set(key, { ecosystem: "npm", name, version, sourceFile: normalized, isDirect: true });
          }
        }
      } catch {
        // Ignore malformed package.json
      }
    }

    if (base === "package-lock.json") {
      try {
        const lock = JSON.parse(file.content) as {
          packages?: Record<string, { version?: string }>;
          dependencies?: Record<string, { version?: string }>;
        };
        if (lock.packages && typeof lock.packages === "object") {
          for (const [pkgPath, entry] of Object.entries(lock.packages)) {
            if (!pkgPath.includes("node_modules/") || !entry?.version) continue;
            const name = pkgPath.split("node_modules/").at(-1);
            if (!name) continue;
            const key = `npm:${name}@${entry.version}`;
            const isDirect = directNpmNames.has(name) || !pkgPath.slice(0, pkgPath.lastIndexOf("node_modules/")).includes("node_modules/");
            const existing = records.get(key);
            if (!existing || (isDirect && !existing.isDirect)) {
              records.set(key, { ecosystem: "npm", name, version: entry.version, sourceFile: normalized, isDirect });
            }
          }
        } else if (lock.dependencies && typeof lock.dependencies === "object") {
          for (const [name, entry] of Object.entries(lock.dependencies)) {
            if (!entry?.version) continue;
            const key = `npm:${name}@${entry.version}`;
            records.set(key, {
              ecosystem: "npm",
              name,
              version: entry.version,
              sourceFile: normalized,
              isDirect: directNpmNames.has(name),
            });
          }
        }
      } catch {
        // Ignore malformed lockfile
      }
    }

    if (/^requirements.*\.txt$/i.test(base)) {
      for (const line of file.content.split(/\r?\n/)) {
        const trimmed = line.split("#")[0]?.trim() ?? "";
        const match = trimmed.match(/^([A-Za-z0-9_.-]+)\s*(?:==|>=|~=)\s*([0-9][A-Za-z0-9._-]*)/);
        if (!match) continue;
        const [, name, version] = match;
        const key = `PyPI:${name.toLowerCase()}@${version}`;
        records.set(key, { ecosystem: "PyPI", name, version, sourceFile: normalized, isDirect: true });
      }
    }

    if (base === "go.mod") {
      for (const line of file.content.split(/\r?\n/)) {
        const match = line.trim().match(/^(?:require\s+)?([a-zA-Z0-9._-]+\/[a-zA-Z0-9._/-]+)\s+v([0-9]+\.[0-9]+\.[0-9][^\s]*)/);
        if (!match) continue;
        const [, name, version] = match;
        const key = `Go:${name}@${version}`;
        records.set(key, {
          ecosystem: "Go",
          name,
          version,
          sourceFile: normalized,
          isDirect: !line.includes("// indirect"),
        });
      }
    }
  }

  return [...records.values()];
}

/** Finds source files that directly import or require a given package name. */
export function findPackageImportsInSource(
  packageName: string,
  sourceFiles: ReadonlyArray<{ path: string; content: string }>,
): string[] {
  const escaped = packageName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(
    `(?:from\\s+["']${escaped}(?:/[^"']*)?["']|require\\s*\\(\\s*["']${escaped}(?:/[^"']*)?["']\\s*\\)|import\\s+["']${escaped}(?:/[^"']*)?["']|\\bimport\\s+${escaped}\\b)`,
  );
  const matches: string[] = [];
  for (const file of sourceFiles) {
    if (pattern.test(file.content)) {
      matches.push(file.path);
      if (matches.length >= 8) break;
    }
  }
  return matches;
}

type OsvBatchVuln = {
  id: string;
  aliases?: string[];
  summary?: string;
  database_specific?: { severity?: string };
  severity?: Array<{ type?: string; score?: string }>;
  affected?: Array<{
    ranges?: Array<{ events?: Array<{ fixed?: string }> }>;
  }>;
};

type OsvBatchResponse = {
  results?: Array<{ vulns?: OsvBatchVuln[] }>;
};

function extractFixedVersion(vuln: OsvBatchVuln): string | null {
  for (const aff of vuln.affected ?? []) {
    for (const range of aff.ranges ?? []) {
      for (const ev of range.events ?? []) {
        if (ev.fixed) return ev.fixed;
      }
    }
  }
  return null;
}

/**
 * Queries the public OSV.dev batch API for exact-version advisories (no API key required)
 * and enriches each hit with source-level import reachability.
 */
export async function auditDependenciesWithOsv(
  dependencies: readonly DependencyRecord[],
  sourceFiles: ReadonlyArray<{ path: string; content: string }>,
  options: { fetchImpl?: typeof fetch; maxPackages?: number } = {},
): Promise<{
  checkedCount: number;
  advisories: DependencyAdvisory[];
  osvLookupStatus: "ok" | "partial" | "unavailable";
  osvError?: string;
}> {
  const fetchFn = options.fetchImpl ?? fetch;
  const maxPackages = Math.max(1, Math.min(400, options.maxPackages ?? 250));
  // Prioritize direct dependencies first so we never drop them on huge lockfiles.
  const prioritized = [...dependencies]
    .sort((a, b) => Number(b.isDirect) - Number(a.isDirect))
    .slice(0, maxPackages);

  if (prioritized.length === 0) {
    return { checkedCount: 0, advisories: [], osvLookupStatus: "ok" };
  }

  const advisories: DependencyAdvisory[] = [];
  let succeededBatches = 0;
  let failedBatches = 0;
  let lastError: string | undefined;

  const batches: DependencyRecord[][] = [];
  for (let offset = 0; offset < prioritized.length; offset += 100) {
    batches.push(prioritized.slice(offset, offset + 100));
  }
  // maxPackages caps this at four requests, each with its own timeout.
  const batchResults = await Promise.all(batches.map(async (batch) => {
    try {
      const response = await fetchFn("https://api.osv.dev/v1/querybatch", {
        method: "POST",
        headers: { "Content-Type": "application/json", "User-Agent": "Cognix-Security/1.0" },
        body: JSON.stringify({
          queries: batch.map((dep) => ({
            package: { name: dep.name, ecosystem: dep.ecosystem },
            version: dep.version,
          })),
        }),
        signal: AbortSignal.timeout(12_000),
      });
      if (!response.ok) {
        return { batch, error: `OSV.dev returned HTTP ${response.status}` };
      }
      const data = (await response.json()) as OsvBatchResponse;
      return { batch, data };
    } catch (error) {
      return { batch, error: error instanceof Error ? error.message : "OSV lookup failed" };
    }
  }));

  const packageImports = new Map<string, string[]>();
  for (const result of batchResults) {
    if ("error" in result) {
      failedBatches += 1;
      lastError = result.error;
      continue;
    }
    try {
      const { batch, data } = result;
      const results = data.results ?? [];
      for (let i = 0; i < batch.length; i += 1) {
        const vulns = results[i]?.vulns ?? [];
        if (vulns.length === 0) continue;
        const dep = batch[i];
        let importedIn = packageImports.get(dep.name);
        if (!importedIn) {
          importedIn = findPackageImportsInSource(dep.name, sourceFiles);
          packageImports.set(dep.name, importedIn);
        }
        const ids = new Set<string>();
        const summaries: string[] = [];
        let severity = "UNKNOWN";
        let fixedVersion: string | null = null;
        for (const vuln of vulns) {
          ids.add(vuln.id);
          for (const alias of vuln.aliases ?? []) ids.add(alias);
          if (vuln.summary && summaries.length < 3) summaries.push(vuln.summary);
          if (vuln.database_specific?.severity && severity === "UNKNOWN") {
            severity = vuln.database_specific.severity;
          }
          if (!fixedVersion) fixedVersion = extractFixedVersion(vuln);
        }
        advisories.push({
          packageName: dep.name,
          ecosystem: dep.ecosystem,
          installedVersion: dep.version,
          sourceFile: dep.sourceFile,
          isDirect: dep.isDirect,
          reachableInSource: importedIn.length > 0,
          importedIn,
          advisoryIds: [...ids].slice(0, 10),
          summary: summaries.join(" | ") || "Vulnerability reported in OSV database",
          severity,
          fixedVersion,
        });
      }
      succeededBatches += 1;
    } catch (error) {
      failedBatches += 1;
      lastError = error instanceof Error ? error.message : "OSV lookup failed";
    }
  }

  return {
    checkedCount: prioritized.length,
    advisories,
    osvLookupStatus: failedBatches === 0 ? "ok" : succeededBatches > 0 ? "partial" : "unavailable",
    ...(lastError ? { osvError: lastError } : {}),
  };
}
