import { describe, expect, it } from "vitest";
import { buildAttackSurfaceMap } from "./attack-surface";
import { auditDependenciesWithOsv, extractDependenciesFromManifests, findPackageImportsInSource } from "./dependency-audit";
import { traceSymbolAcrossFiles } from "./scanner-tools";
import { maskSecretValue, scanFilesWithStaticRules } from "./static-rules";

describe("security static rule engine", () => {
  it("detects high-signal secrets, masks them to 4 chars, and strictly skips .env* files", () => {
    const fakeAwsKey = `AKIA${"IOSFODNN7EXAMPLE"}`;
    const fakeStripeKey = `sk_live_${"1234567890abcdefghijklmno"}`;
    const result = scanFilesWithStaticRules([
      { path: ".env.local", content: `AWS_KEY=${fakeAwsKey}\n` },
      { path: "src/config.ts", content: `export const aws = "${fakeAwsKey}";\nexport const stripe = "${fakeStripeKey}";\n` },
      { path: "src/client.tsx", content: `const leak = process.env.NEXT_PUBLIC_SERVICE_ROLE_SECRET;\n` },
    ]);

    expect(result.skippedEnvFiles).toEqual([".env.local"]);
    expect(result.findings.some((f) => f.ruleId === "secret-aws-access-key")).toBe(true);
    expect(result.findings.some((f) => f.ruleId === "secret-stripe-live-key")).toBe(true);
    expect(result.findings.some((f) => f.ruleId === "secret-next-public-exposure")).toBe(true);

    // Never leak full secret values in snippets
    for (const finding of result.findings) {
      expect(finding.snippet).not.toContain(fakeAwsKey);
      expect(finding.snippet).not.toContain(fakeStripeKey);
    }
    expect(maskSecretValue(fakeAwsKey)).toBe("AKIA…");
  });

  it("detects injection, auth, crypto, and GitHub Actions IaC vulnerabilities", () => {
    const result = scanFilesWithStaticRules([
      {
        path: "src/api/exec.ts",
        content: [
          "import { exec } from 'node:child_process';",
          "export function run(arg: string) { return exec(`ls ${arg}`); }",
          "export function q(id: string) { return pool.query(`SELECT * FROM users WHERE id = ${id}`); }",
          "export function badJwt(t: string) { return jwt.decode(t); }",
          "export const agent = { rejectUnauthorized: false };",
        ].join("\n"),
      },
      {
        path: ".github/workflows/pr.yml",
        content: [
          "on: pull_request_target",
          "permissions: write-all",
          "jobs:",
          "  check:",
          "    steps:",
          "      - run: echo ${{ github.event.pull_request.title }}",
        ].join("\n"),
      },
    ]);

    const ids = new Set(result.findings.map((f) => f.ruleId));
    expect(ids.has("inj-child-process-exec-interp")).toBe(true);
    expect(ids.has("inj-sql-raw-interpolation")).toBe(true);
    expect(ids.has("auth-jwt-decode-unverified")).toBe(true);
    expect(ids.has("crypto-tls-verify-disabled")).toBe(true);
    expect(ids.has("iac-gha-pull-request-target")).toBe(true);
    expect(ids.has("iac-gha-script-injection")).toBe(true);
    expect(ids.has("iac-gha-write-all-permissions")).toBe(true);
  });
});

describe("dependency extraction and OSV audit with reachability", () => {
  it("runs at most four batches concurrently and preserves order when replies arrive in reverse", async () => {
    const dependencies = Array.from({ length: 450 }, (_, index) => ({
      ecosystem: "npm" as const,
      name: `package-${index}`,
      version: "1.0.0",
      sourceFile: "package-lock.json",
      isDirect: false,
    }));
    const replies: Array<(response: Response) => void> = [];
    const fetchImpl: typeof fetch = async () => new Promise<Response>((resolve) => replies.push(resolve));
    const pending = auditDependenciesWithOsv(dependencies, [], { fetchImpl, maxPackages: 450 });
    expect(replies).toHaveLength(4);

    for (let index = replies.length - 1; index >= 0; index -= 1) {
      replies[index](Response.json({ results: [{ vulns: [{ id: `GHSA-batch-${index}` }] }] }));
    }
    const audit = await pending;
    expect(audit.checkedCount).toBe(400);
    expect(audit.osvLookupStatus).toBe("ok");
    expect(audit.advisories.map((entry) => entry.packageName)).toEqual([
      "package-0", "package-100", "package-200", "package-300",
    ]);
  });

  it("retains successful results when another batch fails or has invalid JSON", async () => {
    const dependencies = Array.from({ length: 201 }, (_, index) => ({
      ecosystem: "npm" as const,
      name: `package-${index}`,
      version: "1.0.0",
      sourceFile: "package-lock.json",
      isDirect: false,
    }));
    let requestCount = 0;
    const fetchImpl: typeof fetch = async () => {
      requestCount += 1;
      if (requestCount === 1) return new Response(null, { status: 503 });
      if (requestCount === 2) return new Response("invalid JSON");
      return Response.json({ results: [{ vulns: [{ id: "GHSA-surviving-result" }] }] });
    };
    const audit = await auditDependenciesWithOsv(dependencies, [], { fetchImpl });
    expect(audit.osvLookupStatus).toBe("partial");
    expect(audit.advisories).toHaveLength(1);
    expect(audit.advisories[0].packageName).toBe("package-200");

    const failed = await auditDependenciesWithOsv(dependencies.slice(0, 1), [], {
      fetchImpl: async () => new Response("invalid JSON"),
    });
    expect(failed.osvLookupStatus).toBe("unavailable");
  });

  it("extracts npm, PyPI, and Go dependencies and maps OSV advisories with source reachability", async () => {
    const files = [
      {
        path: "package.json",
        content: JSON.stringify({ dependencies: { lodash: "^4.17.20", next: "16.2.10" } }),
      },
      {
        path: "requirements.txt",
        content: "django==4.2.0\n",
      },
      {
        path: "go.mod",
        content: "require github.com/gin-gonic/gin v1.9.0\n",
      },
      {
        path: "src/utils.ts",
        content: `import merge from "lodash/merge";\nexport const m = merge;\n`,
      },
    ];

    const deps = extractDependenciesFromManifests(files);
    expect(deps.map((d) => `${d.ecosystem}:${d.name}@${d.version}`)).toEqual([
      "npm:lodash@4.17.20",
      "npm:next@16.2.10",
      "PyPI:django@4.2.0",
      "Go:github.com/gin-gonic/gin@1.9.0",
    ]);

    expect(findPackageImportsInSource("lodash", files)).toEqual(["src/utils.ts"]);
    expect(findPackageImportsInSource("next", files)).toEqual([]);

    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          results: [
            {
              vulns: [
                {
                  id: "GHSA-35jh-r3h4-6jhm",
                  aliases: ["CVE-2021-23337"],
                  summary: "Command Injection in lodash",
                  database_specific: { severity: "HIGH" },
                  affected: [{ ranges: [{ events: [{ fixed: "4.17.21" }] }] }],
                },
              ],
            },
            { vulns: [] },
            { vulns: [] },
            { vulns: [] },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );

    const audit = await auditDependenciesWithOsv(deps, files, { fetchImpl: mockFetch });
    expect(audit.osvLookupStatus).toBe("ok");
    expect(audit.advisories).toHaveLength(1);
    expect(audit.advisories[0]).toMatchObject({
      packageName: "lodash",
      installedVersion: "4.17.20",
      reachableInSource: true,
      importedIn: ["src/utils.ts"],
      fixedVersion: "4.17.21",
      severity: "HIGH",
    });
    expect(audit.advisories[0]?.advisoryIds).toContain("CVE-2021-23337");
  });
});

describe("attack surface mapper and dataflow tracer", () => {
  it("inventories API routes, server actions, unauthenticated candidates, and traces symbols", () => {
    const files = [
      { path: ".env", content: "SECRET=hidden" },
      { path: "package.json", content: "{}" },
      { path: "src/middleware.ts", content: "export function middleware() {}" },
      {
        path: "src/app/api/admin/delete/route.ts",
        content: `import { deleteUser } from "@/lib/users";\nexport async function DELETE(req: Request) { return deleteUser(req); }\n`,
      },
      {
        path: "src/app/api/profile/route.ts",
        content: `export async function GET() { const user = await getViewer(); return Response.json(user); }\n`,
      },
      {
        path: "src/lib/users.ts",
        content: `export async function deleteUser(req: Request) { return Response.json({ ok: true }); }\n`,
      },
    ];

    const map = buildAttackSurfaceMap(files);
    expect(map.skippedEnvFiles).toEqual([".env"]);
    expect(map.entryPoints).toHaveLength(2);
    expect(map.unauthenticatedCandidates).toEqual(["src/app/api/admin/delete/route.ts [DELETE]"]);
    expect(map.authAndMiddlewareFiles).toContain("src/middleware.ts");

    const trace = traceSymbolAcrossFiles(files, "deleteUser");
    expect(trace.definitionCount).toBe(1);
    expect(trace.importCount).toBe(1);
    expect(trace.referenceCount).toBe(1);
    expect(trace.definitions[0]?.file).toBe("src/lib/users.ts");
  });
});
