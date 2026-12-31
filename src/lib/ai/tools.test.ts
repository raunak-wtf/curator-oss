import { describe, expect, it } from "vitest";
import {
  agentTools,
  applyExactEdit,
  applyTransactionalEdits,
  detectCloudStorageWarnings,
  executeAgentTool,
  isPrivateNetworkAddress,
  projectRelativePath,
} from "./tools";

describe("preview verification", () => {
  const layouts = [390, 768, 1440].map(width => ({
    width, overflow: 0, hasContent: true, missingAlt: 0, brokenImages: 0,
  }));
  const project = { mode: "build" } as Parameters<typeof executeAgentTool>[0];
  const sandbox = {
    getWorkDir: async () => "/home/test",
    process: {
      executeCommand: async (cmd: string) => {
        if (!cmd.startsWith("curl ")) {
          return { exitCode: 0, result: JSON.stringify({ layouts, errors: 0, failedRequests: 0 }) };
        }
        const html = cmd.includes("3000/'");
        return { exitCode: 0, result: "HTTP/1.1 200 OK\r\nContent-Type: " +
          (html ? "text/html\r\n\r\n<h1>Welcome</h1>" : "application/json\r\n\r\n{}") };
      },
    },
  } as unknown as Parameters<typeof executeAgentTool>[1];

  it("blocks a JSON-only required page even when the homepage renders at every width", async () => {
    const routes = ["/", "/checkout"];
    const result = await executeAgentTool(project, sandbox, "inspect_preview", { routes }, { pageRoutes: routes });
    expect(result.browserState).toBe("issues");
    expect(JSON.parse(result.output).failedRoutes).toMatchObject([{ route: "/checkout", expectedHtml: true }]);
  });

  it("still accepts a JSON response from a separate API smoke test", async () => {
    const routes = ["/", "/api/health"];
    const result = await executeAgentTool(project, sandbox, "inspect_preview", { routes }, { pageRoutes: ["/"] });
    expect(result.browserState).toBe("clean");
  });
});

describe("agent tool contract", () => {
  it("exposes discovery, editing, terminal, process, preview, and web tools", () => {
    const names = agentTools.map((tool) => tool.function.name);
    expect(names).toEqual(expect.arrayContaining([
      "find_files",
      "search_files",
      "read_file",
      "read_files",
      "write_file",
      "edit_file",
      "batch_edit_files",
      "move_file",
      "delete_file",
      "run_command",
      "get_process_logs",
      "list_processes",
      "stop_process",
      "inspect_preview",
      "read_preview_console",
      "web_search",
      "fetch_url",
      "get_preview_url",
    ]));
  });
});

describe("projectRelativePath", () => {
  it("keeps normal project-relative paths unchanged", () => {
    expect(projectRelativePath("/root/app", "package.json")).toBe("package.json");
    expect(projectRelativePath("/root/app", "app/page.tsx")).toBe("app/page.tsx");
  });

  it("removes accidental absolute and slashless project-root prefixes", () => {
    expect(projectRelativePath("/root/app", "/root/app/app/page.tsx")).toBe("app/page.tsx");
    expect(projectRelativePath("/root/app", "root/app/components/feed.tsx")).toBe("components/feed.tsx");
  });

  it("normalizes exact roots, trailing slashes, and dot segments", () => {
    expect(projectRelativePath("/root/app", "/root/app")).toBe("");
    expect(projectRelativePath("/root/app/", "root/app/")).toBe("");
    expect(projectRelativePath("/root/app", "./app/./page.tsx")).toBe("app/page.tsx");
  });

  it("rejects parent-directory traversal even when normalization could hide it", () => {
    expect(() => projectRelativePath("/root/app", "app/../secrets.txt")).toThrow("Path must stay inside the project.");
    expect(() => projectRelativePath("/root/app", "..\\secrets.txt")).toThrow("Path must stay inside the project.");
  });
});

describe("applyExactEdit", () => {
  it("applies one unique surgical edit without interpreting replacement tokens", () => {
    expect(applyExactEdit("const label = 'Old';", "'Old'", "'$& New'")).toEqual({
      content: "const label = '$& New';",
      matches: 1,
    });
  });

  it("requires unique context unless replaceAll is explicit", () => {
    expect(() => applyExactEdit("old old", "old", "new")).toThrow("matched 2 places");
    expect(applyExactEdit("old old", "old", "new", true)).toEqual({ content: "new new", matches: 2 });
  });

  it("rejects stale text instead of overwriting the file", () => {
    expect(() => applyExactEdit("current", "stale", "new")).toThrow("exact text was not found");
  });

  it("applies multi-file transactional edits atomically and fails cleanly on stale context", () => {
    const initial = new Map<string, string>([
      ["src/a.ts", "export const a = 1;\nexport const b = 2;"],
      ["src/b.ts", "export const title = 'Old';"],
    ]);

    const committed = applyTransactionalEdits(initial, [
      { path: "src/a.ts", oldText: "a = 1", newText: "a = 10" },
      { path: "src/a.ts", oldText: "b = 2", newText: "b = 20" },
      { path: "src/b.ts", oldText: "'Old'", newText: "'New'" },
    ]);
    expect(committed.updatedFiles.get("src/a.ts")?.after).toBe("export const a = 10;\nexport const b = 20;");
    expect(committed.updatedFiles.get("src/a.ts")?.matches).toBe(2);
    expect(committed.updatedFiles.get("src/b.ts")?.after).toBe("export const title = 'New';");

    expect(() =>
      applyTransactionalEdits(initial, [
        { path: "src/a.ts", oldText: "a = 1", newText: "a = 99" },
        { path: "src/b.ts", oldText: "missing", newText: "nope" },
      ]),
    ).toThrow(/No files were modified/);
  });
});

describe("public web tool network boundaries", () => {
  it("blocks loopback, link-local, and private addresses", () => {
    expect(isPrivateNetworkAddress("127.0.0.1")).toBe(true);
    expect(isPrivateNetworkAddress("169.254.169.254")).toBe(true);
    expect(isPrivateNetworkAddress("10.0.0.8")).toBe(true);
    expect(isPrivateNetworkAddress("172.20.0.1")).toBe(true);
    expect(isPrivateNetworkAddress("192.168.1.2")).toBe(true);
    expect(isPrivateNetworkAddress("::1")).toBe(true);
    expect(isPrivateNetworkAddress("fd00::1")).toBe(true);
  });

  it("permits ordinary public addresses", () => {
    expect(isPrivateNetworkAddress("1.1.1.1")).toBe(false);
    expect(isPrivateNetworkAddress("2606:4700:4700::1111")).toBe(false);
  });
});

describe("Cloud Storage SigV4 compatibility checks", () => {
  it("warns when S3Client omits AWS SDK v3.729+ WHEN_REQUIRED checksum flags", () => {
    const warnings = detectCloudStorageWarnings(`
      export const s3 = new S3Client({
        region: "auto",
        endpoint: process.env.S3_ENDPOINT,
        forcePathStyle: true,
      });
    `);
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain("SignatureDoesNotMatch");
  });

  it("warns when getSignedUrl uses ResponseContentDisposition", () => {
    const warnings = detectCloudStorageWarnings(`
      const url = await getSignedUrl(s3, new GetObjectCommand({ Bucket, Key, ResponseContentDisposition: "attachment" }));
    `);
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain("ResponseContentDisposition");
  });

  it("returns no warnings for properly configured S3Client", () => {
    const warnings = detectCloudStorageWarnings(`
      export const s3 = new S3Client({
        region: "auto",
        endpoint: process.env.S3_ENDPOINT,
        forcePathStyle: true,
        requestChecksumCalculation: "WHEN_REQUIRED",
        responseChecksumValidation: "WHEN_REQUIRED",
      });
    `);
    expect(warnings).toEqual([]);
  });
});

it("searches a single source file from the project root", async () => {
  const { executeAgentTool } = await import("./tools");
  const calls: string[][] = [];
  const sandbox = {
    getWorkDir: async () => "/work",
    process: { executeCommand: async (command: string, cwd: string) => {
      calls.push([command, cwd]);
      return { exitCode: 0, result: "src/components/travel.tsx:1:export function Trip()" };
    } },
  };
  const result = await executeAgentTool({ mode: "build" } as Parameters<typeof executeAgentTool>[0],
    sandbox as unknown as Parameters<typeof executeAgentTool>[1], "search_files",
    { query: "Trip", directory: "src/components/travel.tsx" });
  expect(calls[0][1]).toBe("/work/app");
  expect(calls[0][0]).toContain("'src/components/travel.tsx'");
  expect(result.output).toContain("Trip");
});
