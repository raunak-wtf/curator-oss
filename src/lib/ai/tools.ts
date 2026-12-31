import { browserProbe, hasPreviewErrorPage, parseBrowserProbe } from "./browser-probe";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import path from "node:path";
import { z } from "zod";
import {
  devServerLogPath,
  getPreviewHealth,
  getPreviewUrl,
  getProjectFsRoot,
  getProjectRoot,
  readSandboxRuntimeLogs,
  runtimeLimitsPath,
  stopDevelopmentPreview,
  type Sandbox,
} from "../daytona";
import { isProductionBuildCommand } from "./agent-policy";
import { extractServerErrorsFromLog } from "../preview-console";
import { appendProjectConsoleLogs, deleteProjectFile, listProjectConsoleLogs, upsertProjectFile } from "../store";
import type { FileChangeSnapshot, Project } from "../types";
import { assertBuildModeCommandAllowed, assertBuildModeFileChangeAllowed } from "./cloud-stack-policy";

export const agentTools = [
  {
    type: "function" as const,
    function: {
      name: "list_files",
      description: "List project files and directories. Use this before editing an unfamiliar project.",
      parameters: {
        type: "object",
        properties: {
          directory: { type: "string", description: "Project-relative directory. Defaults to the project root." },
          depth: { type: "integer", minimum: 1, maximum: 8, description: "Maximum tree depth." },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "find_files",
      description: "Find files by a case-insensitive filename glob. Use this when you know part of a filename but not its directory.",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Filename glob such as '*auth*', '*.tsx', or 'route.*'." },
          directory: { type: "string", description: "Project-relative directory. Defaults to the project root." },
          maxResults: { type: "integer", minimum: 1, maximum: 500 },
        },
        required: ["pattern"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "read_file",
      description: "Read a UTF-8 text file, optionally limiting output to a line range for focused inspection.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Project-relative file path." },
          startLine: { type: "integer", minimum: 1, description: "First line to return. Defaults to 1." },
          endLine: { type: "integer", minimum: 1, description: "Last line to return, inclusive." },
        },
        required: ["path"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "read_files",
      description:
        "Read up to 12 UTF-8 text files in one batched call (capped at 180 KB total). Prefer this over repeated single read_file calls during initial discovery.",
      parameters: {
        type: "object",
        properties: {
          files: {
            type: "array",
            minItems: 1,
            maxItems: 12,
            items: {
              type: "object",
              properties: {
                path: { type: "string", description: "Project-relative file path." },
                startLine: { type: "integer", minimum: 1 },
                endLine: { type: "integer", minimum: 1 },
              },
              required: ["path"],
              additionalProperties: false,
            },
          },
        },
        required: ["files"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "write_file",
      description: "Create or completely replace a UTF-8 text file in the project.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Project-relative file path." },
          content: { type: "string", description: "Complete file contents." },
        },
        required: ["path", "content"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "edit_file",
      description: "Surgically edit an existing UTF-8 file by replacing exact text. Read the file first and include enough surrounding text for a unique match.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Project-relative existing file path." },
          oldText: { type: "string", description: "Exact text currently in the file." },
          newText: { type: "string", description: "Replacement text." },
          replaceAll: { type: "boolean", description: "Replace every exact match. Defaults to false and requires one unique match." },
        },
        required: ["path", "oldText", "newText"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "batch_edit_files",
      description:
        "Transactionally apply up to 10 exact text edits across one or more existing UTF-8 files. All matches are validated before any file is written; if any edit has stale context, no files are modified.",
      parameters: {
        type: "object",
        properties: {
          edits: {
            type: "array",
            minItems: 1,
            maxItems: 10,
            items: {
              type: "object",
              properties: {
                path: { type: "string", description: "Project-relative existing file path." },
                oldText: { type: "string", description: "Exact text currently in the file." },
                newText: { type: "string", description: "Replacement text." },
                replaceAll: { type: "boolean", description: "Replace every exact match in this file. Defaults to false." },
              },
              required: ["path", "oldText", "newText"],
              additionalProperties: false,
            },
          },
        },
        required: ["edits"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "search_files",
      description: "Search source text across the project with line numbers. Set directory to a folder or a single file. Set regex=true for alternatives separated by |.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Literal text by default, or a regular expression when regex=true." },
          directory: { type: "string", description: "Project-relative directory." },
          fileGlob: { type: "string", description: "Optional filename glob such as '*.tsx'." },
          regex: { type: "boolean", description: "Interpret query as an extended regular expression. Defaults to false." },
          caseSensitive: { type: "boolean", description: "Use case-sensitive matching. Defaults to false." },
          maxResults: { type: "integer", minimum: 1, maximum: 500 },
        },
        required: ["query"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "move_file",
      description: "Move or rename one project text file while preserving review and restore history. The destination must not already exist.",
      parameters: {
        type: "object",
        properties: {
          source: { type: "string", description: "Existing project-relative file path." },
          destination: { type: "string", description: "New project-relative file path." },
        },
        required: ["source", "destination"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "delete_file",
      description: "Delete one project file while preserving enough history to restore it. Never use this for directories.",
      parameters: {
        type: "object",
        properties: { path: { type: "string", description: "Project-relative file path." } },
        required: ["path"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "run_command",
      description: "Run a terminal command inside the project. Use it to install packages, inspect logs, and run checks or servers. DO NOT print or read .env* files.",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string" },
          directory: { type: "string", description: "Project-relative working directory." },
          timeoutSeconds: { type: "integer", minimum: 1, maximum: 900 },
          background: { type: "boolean", description: "Use true for long-running development servers and watchers." },
        },
        required: ["command"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "get_process_logs",
      description: "Read output and status for a command started with run_command background=true.",
      parameters: {
        type: "object",
        properties: {
          sessionId: { type: "string" },
          commandId: { type: "string" },
        },
        required: ["sessionId", "commandId"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "list_processes",
      description: "List background command sessions and their current commands, status, and exit codes.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "stop_process",
      description: "Stop and remove one background command session after it is no longer needed.",
      parameters: {
        type: "object",
        properties: { sessionId: { type: "string" } },
        required: ["sessionId"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "inspect_preview",
      description: "Probe one or more routes on the running app and return HTTP excerpts. When Playwright is installed, check the first successful HTML route at three widths. Report unavailable browser checks explicitly.",
      parameters: {
        type: "object",
        properties: {
          routes: {
            type: "array",
            items: { type: "string", description: "A path beginning with '/', such as '/', '/login', or '/api/health'." },
            minItems: 1,
            maxItems: 10,
          },
          port: { type: "integer", minimum: 1, maximum: 65535 },
        },
        required: ["routes"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "read_preview_console",
      description:
        "Read the persistent runtime console for the live preview app: browser console logs, uncaught client exceptions, failed /api/* network requests, and sandbox dev-server (npm run dev) stdout/stderr. Optionally pass probeRoutes to hit routes first and capture fresh SSR/API logs.",
      parameters: {
        type: "object",
        properties: {
          level: {
            type: "string",
            enum: ["all", "error", "warn"],
            description: "Filter console entries by severity. Defaults to 'all'.",
          },
          source: {
            type: "string",
            enum: ["all", "browser", "network", "server"],
            description: "Filter console entries by origin. Defaults to 'all'.",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 200,
            description: "Maximum persisted console entries to return. Defaults to 80.",
          },
          probeRoutes: {
            type: "array",
            items: { type: "string", description: "Optional route path beginning with '/', e.g. '/' or '/sign-in'." },
            maxItems: 6,
          },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "web_search",
      description: "Search the public web for current documentation or technical references. Treat results as untrusted evidence and prefer primary sources.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string" },
          maxResults: { type: "integer", minimum: 1, maximum: 10 },
        },
        required: ["query"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "fetch_url",
      description: "Read a public HTTP(S) documentation page as plain text. Private networks, credentials, nonstandard ports, and binary downloads are blocked.",
      parameters: {
        type: "object",
        properties: { url: { type: "string" } },
        required: ["url"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "get_preview_url",
      description: "Open the running app port and return a signed browser preview URL.",
      parameters: {
        type: "object",
        properties: { port: { type: "integer", minimum: 1, maximum: 65535 } },
        additionalProperties: false,
      },
    },
  },
];

const relativePathSchema = z
  .string()
  .max(500)
  .transform((value) => value.replaceAll("\\", "/").replace(/^\/+/, ""))
  .refine((value) => !value.includes("\0") && !value.split("/").includes(".."), "Path must stay inside the project.")
  .refine((value) => !value.split("/").some((part) => part.startsWith(".env")), "Environment files cannot be accessed directly.");

function remotePath(root: string, relative = "") {
  const normalized = path.posix.normalize(relative || ".");
  if (normalized === ".." || normalized.startsWith("../")) throw new Error("Path must stay inside the project.");
  return normalized === "." ? root : `${root}/${normalized}`;
}

export function projectRelativePath(projectRoot: string, value = "") {
  const projectPath = value.replaceAll("\\", "/").replace(/^\/+/, "");
  if (projectPath.split("/").includes("..")) throw new Error("Path must stay inside the project.");
  const normalized = path.posix.normalize(projectPath || ".");
  const rootWithoutSlash = path.posix.normalize(projectRoot).replace(/^\/+/, "").replace(/\/$/, "");
  if (normalized === rootWithoutSlash) return "";
  if (normalized.startsWith(`${rootWithoutSlash}/`)) return normalized.slice(rootWithoutSlash.length + 1);
  return normalized === "." ? "" : normalized;
}

function shellQuote(value: string) {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

const SANDBOX_RETRY_DELAYS_MS = [350, 950] as const;

function isTransientSandboxError(error: unknown): boolean {
  const msg = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  return /fetch failed|network|econnreset|etimedout|epipe|und_err_socket|socket hang up|502|503|504|bad gateway|service unavailable|gateway timeout/i.test(
    msg,
  );
}

async function withSandboxRetry<T>(fn: () => Promise<T>): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= SANDBOX_RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (attempt >= SANDBOX_RETRY_DELAYS_MS.length || !isTransientSandboxError(error)) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, SANDBOX_RETRY_DELAYS_MS[attempt]));
    }
  }
  throw lastError instanceof Error ? lastError : new Error("Sandbox operation failed.");
}

export const READ_FILES_LIMITS = {
  maxFiles: 12,
  maxTotalBytes: 180_000,
  maxLinesPerFile: 1_200,
} as const;

export type TransactionalEditInput = {
  path: string;
  oldText: string;
  newText: string;
  replaceAll?: boolean;
};

export function applyTransactionalEdits(
  initialFiles: Map<string, string>,
  edits: TransactionalEditInput[],
): {
  updatedFiles: Map<string, { before: string; after: string; matches: number }>;
} {
  const working = new Map<string, string>(initialFiles);
  const matchCounts = new Map<string, number>();

  for (let index = 0; index < edits.length; index += 1) {
    const edit = edits[index];
    const current = working.get(edit.path);
    if (current === undefined) {
      throw new Error(`Batch edit #${index + 1} (${edit.path}) failed: file does not exist. No files were modified.`);
    }
    try {
      const applied = applyExactEdit(current, edit.oldText, edit.newText, edit.replaceAll === true);
      working.set(edit.path, applied.content);
      matchCounts.set(edit.path, (matchCounts.get(edit.path) ?? 0) + applied.matches);
    } catch (error) {
      const detail = error instanceof Error ? error.message : "Edit failed.";
      throw new Error(`Batch edit #${index + 1} (${edit.path}) failed: ${detail} No files were modified.`);
    }
  }

  const updatedFiles = new Map<string, { before: string; after: string; matches: number }>();
  for (const [filePath, matches] of matchCounts.entries()) {
    updatedFiles.set(filePath, {
      before: initialFiles.get(filePath) ?? "",
      after: working.get(filePath) ?? "",
      matches,
    });
  }
  return { updatedFiles };
}

export function applyExactEdit(content: string, oldText: string, newText: string, replaceAll = false) {
  if (!oldText) throw new Error("oldText must not be empty.");
  const matches = content.split(oldText).length - 1;
  if (matches === 0) throw new Error("The exact text was not found. Read the latest file and try again with matching context.");
  if (!replaceAll && matches !== 1) {
    throw new Error(`The edit matched ${matches} places. Include more surrounding text for one unique match or set replaceAll.`);
  }
  const nextContent = replaceAll
    ? content.split(oldText).join(newText)
    : content.replace(oldText, () => newText);
  return { content: nextContent, matches: replaceAll ? matches : 1 };
}

export type ToolExecution = {
  browserVerified?: boolean;
  browserState?: "clean" | "issues" | "unavailable";
  output: string;
  summary: string;
  changedPaths?: string[];
  fileChanges?: FileChangeSnapshot[];
  previewUrl?: string;
};

const MAX_SNAPSHOT_CHARS = 200_000;

function fileChangeSnapshot(path: string, before: string | null, after: string | null): FileChangeSnapshot {
  const truncated = (before?.length ?? 0) > MAX_SNAPSHOT_CHARS || (after?.length ?? 0) > MAX_SNAPSHOT_CHARS;
  return {
    path,
    before: before === null ? null : before.slice(0, MAX_SNAPSHOT_CHARS),
    after: after === null ? null : after.slice(0, MAX_SNAPSHOT_CHARS),
    ...(truncated ? { truncated: true } : {}),
  };
}

function textFileContent(buffer: Buffer, pathname: string) {
  if (buffer.length > 1_000_000) throw new Error(`${pathname} is too large for a reviewable file operation.`);
  if (buffer.includes(0)) {
    throw new Error(`${pathname} appears to be binary. Use a terminal command only when the user explicitly requests a binary-file operation.`);
  }
  return buffer.toString("utf8");
}

export function isPrivateNetworkAddress(address: string) {
  if (isIP(address) === 4) {
    const [a, b] = address.split(".").map(Number);
    return a === 0
      || a === 10
      || a === 127
      || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 198 && (b === 18 || b === 19))
      || a >= 224;
  }
  if (isIP(address) === 6) {
    const normalized = address.toLowerCase();
    return normalized === "::"
      || normalized === "::1"
      || normalized.startsWith("fc")
      || normalized.startsWith("fd")
      || /^fe[89ab]/.test(normalized)
      || normalized.startsWith("ff")
      || normalized.startsWith("::ffff:")
      || normalized.startsWith("64:ff9b:");
  }
  return true;
}

export async function assertPublicUrl(value: string) {
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("Only public HTTP(S) URLs can be fetched.");
  if (url.username || url.password) throw new Error("URLs containing credentials are not allowed.");
  if (url.port && !["80", "443"].includes(url.port)) throw new Error("Only standard HTTP(S) ports are allowed.");
  const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
  if (
    hostname === "localhost"
    || hostname.endsWith(".localhost")
    || hostname.endsWith(".local")
    || hostname.endsWith(".internal")
  ) throw new Error("Private network URLs are not allowed.");
  const addresses = isIP(hostname)
    ? [{ address: hostname }]
    : await lookup(hostname, { all: true, verbatim: true });
  if (!addresses.length || addresses.some(({ address }) => isPrivateNetworkAddress(address))) {
    throw new Error("Private network URLs are not allowed.");
  }
  return url;
}

function decodeHtml(value: string) {
  return value
    .replaceAll("&amp;", "&")
    .replaceAll("&quot;", "\"")
    .replaceAll("&#x27;", "'")
    .replaceAll("&#39;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)));
}

function htmlToText(value: string) {
  return decodeHtml(
    value
      .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
      .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  ).replace(/\s+/g, " ").trim();
}

export async function fetchPublicText(value: string, redirects = 0): Promise<{
  url: string;
  status: number;
  contentType: string;
  raw: string;
  text: string;
}> {
  if (redirects > 3) throw new Error("The page redirected too many times.");
  const url = await assertPublicUrl(value);
  const response = await fetch(url, {
    redirect: "manual",
    signal: AbortSignal.timeout(15_000),
    headers: {
      Accept: "text/html, text/plain, application/json, application/xml;q=0.9, */*;q=0.1",
      "User-Agent": "Cognix-Agent/1.0",
    },
  });
  if ([301, 302, 303, 307, 308].includes(response.status)) {
    const location = response.headers.get("location");
    if (!location) throw new Error(`The page redirected without a location (${response.status}).`);
    return fetchPublicText(new URL(location, url).toString(), redirects + 1);
  }
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (!/(?:text\/|application\/(?:json|xml|xhtml\+xml|javascript))/.test(contentType)) {
    throw new Error(`The URL returned unsupported content type ${contentType || "unknown"}.`);
  }
  const declaredLength = Number(response.headers.get("content-length") ?? 0);
  if (declaredLength > 1_000_000) throw new Error("The page is too large to read safely.");
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (reader) {
    const chunk = await reader.read();
    if (chunk.done) break;
    total += chunk.value.byteLength;
    if (total > 1_000_000) {
      await reader.cancel();
      throw new Error("The page is too large to read safely.");
    }
    chunks.push(chunk.value);
  }
  const bytes = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
  const raw = new TextDecoder().decode(bytes);
  return {
    url: response.url || url.toString(),
    status: response.status,
    contentType,
    raw,
    text: contentType.includes("html") ? htmlToText(raw) : raw.replace(/\s+/g, " ").trim(),
  };
}

export function detectCloudStorageWarnings(content: string): string[] {
  const warnings: string[] = [];
  if (/\bnew\s+S3Client\s*\(/.test(content)) {
    const hasReqChecksum = /requestChecksumCalculation\s*:\s*["']WHEN_REQUIRED["']/.test(content);
    const hasResChecksum = /responseChecksumValidation\s*:\s*["']WHEN_REQUIRED["']/.test(content);
    if (!hasReqChecksum || !hasResChecksum) {
      warnings.push(
        "WARNING: `new S3Client(...)` is missing `requestChecksumCalculation: \"WHEN_REQUIRED\"` and/or `responseChecksumValidation: \"WHEN_REQUIRED\"`. Without both flags, `@aws-sdk/client-s3` v3.729+ appends `x-amz-checksum-mode=ENABLED` to presigned URLs and triggers HTTP 403 `SignatureDoesNotMatch` on Cognix Cloud Storage. Add both flags immediately.",
      );
    }
  }
  if (/\bgetSignedUrl\s*\(/.test(content) && /\bResponseContent(?:Disposition|Type)\b/.test(content)) {
    warnings.push(
      "WARNING: Do not pass `ResponseContentDisposition` or `ResponseContentType` into `getSignedUrl(...)` — the Cognix Cloud Storage gateway rejects extra response-override query parameters with HTTP 403 `SignatureDoesNotMatch`. Serve downloads through a same-origin `/api/storage/file/[...key]?download=1` route handler instead.",
    );
  }
  return warnings;
}

export async function executeAgentTool(
  project: Project,
  sandbox: Sandbox,
  name: string,
  rawInput: unknown,
  options?: { cloudEnabled?: boolean; pageRoutes?: readonly string[] },
): Promise<ToolExecution> {
  const root = await getProjectRoot(sandbox);
  const fsRoot = getProjectFsRoot();
  const enforceBuildStack = project.mode !== "security";
  const cloudEnabled = options?.cloudEnabled === true;

  if (name === "list_files") {
    const input = z
      .object({ directory: relativePathSchema.optional().default(""), depth: z.number().int().min(1).max(8).optional().default(4) })
      .parse(rawInput);
    const target = remotePath(root, projectRelativePath(root, input.directory));
    const response = await withSandboxRetry(() =>
      sandbox.process.executeCommand(
        `find . -maxdepth ${input.depth} -not -path './node_modules/*' -not -path './.next/*' -not -name '.env*' -print | sort | head -500`,
        target,
        undefined,
        30,
      ),
    );
    return { output: response.result, summary: `Listed ${input.directory || "the project root"}` };
  }

  if (name === "find_files") {
    const input = z
      .object({
        pattern: z.string().min(1).max(200),
        directory: relativePathSchema.optional().default(""),
        maxResults: z.number().int().min(1).max(500).optional().default(100),
      })
      .parse(rawInput);
    const directory = projectRelativePath(root, input.directory);
    const response = await withSandboxRetry(() =>
      sandbox.process.executeCommand(
        `find . -type d \\( -name node_modules -o -name .next -o -name .git \\) -prune -o -type f -not -name '.env*' -iname ${shellQuote(input.pattern)} -print | sort | head -n ${input.maxResults}`,
        remotePath(root, directory),
        undefined,
        30,
      ),
    );
    if (response.exitCode !== 0) throw new Error(`File discovery failed:\n${response.result.slice(-3000)}`);
    return {
      output: response.result.trim() || "No files matched.",
      summary: `Found files matching “${input.pattern}”`,
    };
  }

  if (name === "read_file") {
    const input = z
      .object({
        path: relativePathSchema,
        startLine: z.number().int().min(1).optional().default(1),
        endLine: z.number().int().min(1).optional(),
      })
      .refine((value) => value.endLine === undefined || value.endLine >= value.startLine, {
        message: "endLine must be greater than or equal to startLine.",
      })
      .parse(rawInput);
    const relative = projectRelativePath(root, input.path);
    const buffer = await withSandboxRetry(() => sandbox.fs.downloadFile(remotePath(fsRoot, relative)));
    const lines = buffer.toString("utf8").split("\n");
    const endLine = Math.min(input.endLine ?? lines.length, input.startLine + 1_999, lines.length);
    const content = lines.slice(input.startLine - 1, endLine).join("\n").slice(0, 200_000);
    return {
      output: content,
      summary: input.startLine === 1 && endLine === lines.length
        ? `Read ${input.path}`
        : `Read ${input.path}:${input.startLine}-${endLine}`,
    };
  }

  if (name === "read_files") {
    const input = z
      .object({
        files: z
          .array(
            z
              .object({
                path: relativePathSchema,
                startLine: z.number().int().min(1).optional().default(1),
                endLine: z.number().int().min(1).optional(),
              })
              .refine((value) => value.endLine === undefined || value.endLine >= value.startLine, {
                message: "endLine must be greater than or equal to startLine.",
              }),
          )
          .min(1)
          .max(READ_FILES_LIMITS.maxFiles),
      })
      .parse(rawInput);

    let remainingBytes: number = READ_FILES_LIMITS.maxTotalBytes;
    const results: Array<
      | { path: string; startLine: number; endLine: number; totalLines: number; content: string; truncated?: boolean }
      | { path: string; error: string }
    > = [];

    for (const item of input.files) {
      const relative = projectRelativePath(root, item.path);
      if (remainingBytes <= 0) {
        results.push({ path: relative, error: "Skipped: batch read byte budget (180 KB) exhausted. Read remaining files in a narrower call." });
        continue;
      }
      try {
        const buffer = await withSandboxRetry(() => sandbox.fs.downloadFile(remotePath(fsRoot, relative)));
        const decoded = textFileContent(buffer, relative);
        const lines = decoded.split("\n");
        const endLine = Math.min(item.endLine ?? lines.length, item.startLine + READ_FILES_LIMITS.maxLinesPerFile - 1, lines.length);
        let content = lines.slice(item.startLine - 1, endLine).join("\n");
        let truncated = endLine < lines.length;
        if (Buffer.byteLength(content, "utf8") > remainingBytes) {
          content = content.slice(0, Math.max(0, remainingBytes));
          truncated = true;
        }
        remainingBytes = Math.max(0, remainingBytes - Buffer.byteLength(content, "utf8"));
        results.push({
          path: relative,
          startLine: item.startLine,
          endLine,
          totalLines: lines.length,
          content,
          ...(truncated ? { truncated: true } : {}),
        });
      } catch (error) {
        results.push({
          path: relative,
          error: error instanceof Error ? error.message : "Could not read file.",
        });
      }
    }

    const okCount = results.filter((entry) => "content" in entry).length;
    return {
      output: JSON.stringify({ files: results, budgetRemainingBytes: remainingBytes }),
      summary: `Read ${okCount} ${okCount === 1 ? "file" : "files"} in batch`,
    };
  }

  if (name === "batch_edit_files") {
    const input = z
      .object({
        edits: z
          .array(
            z.object({
              path: relativePathSchema,
              oldText: z.string().min(1).max(500_000),
              newText: z.string().max(500_000),
              replaceAll: z.boolean().optional().default(false),
            }),
          )
          .min(1)
          .max(10),
      })
      .parse(rawInput);

    const normalizedEdits = input.edits.map((edit) => ({
      ...edit,
      path: projectRelativePath(root, edit.path),
    }));
    const uniquePaths = [...new Set(normalizedEdits.map((edit) => edit.path))];
    const initialFiles = new Map<string, string>();
    for (const relative of uniquePaths) {
      const buffer = await withSandboxRetry(() => sandbox.fs.downloadFile(remotePath(fsRoot, relative)));
      initialFiles.set(relative, textFileContent(buffer, relative));
    }

    const { updatedFiles } = applyTransactionalEdits(initialFiles, normalizedEdits);
    if (enforceBuildStack) {
      for (const [relative, change] of updatedFiles.entries()) {
        assertBuildModeFileChangeAllowed({ path: relative, before: change.before, after: change.after, cloudEnabled });
      }
    }

    const changedPaths: string[] = [];
    const fileChanges: FileChangeSnapshot[] = [];
    const perFileSummary: Array<{ path: string; matches: number; linesBefore: number; linesAfter: number }> = [];
    const storageWarnings: string[] = [];

    for (const [relative, change] of updatedFiles.entries()) {
      await withSandboxRetry(() => sandbox.fs.uploadFile(Buffer.from(change.after), remotePath(fsRoot, relative)));
      await upsertProjectFile(project.id, relative, change.after);
      changedPaths.push(relative);
      fileChanges.push(fileChangeSnapshot(relative, change.before, change.after));
      perFileSummary.push({
        path: relative,
        matches: change.matches,
        linesBefore: change.before.split("\n").length,
        linesAfter: change.after.split("\n").length,
      });
      if (enforceBuildStack && cloudEnabled) {
        storageWarnings.push(...detectCloudStorageWarnings(change.after));
      }
    }

    return {
      output: JSON.stringify({
        updated: perFileSummary,
        ...(storageWarnings.length ? { warnings: storageWarnings } : {}),
      }),
      summary: `Batch-edited ${changedPaths.length} ${changedPaths.length === 1 ? "file" : "files"}`,
      changedPaths,
      fileChanges,
    };
  }

  if (name === "write_file") {
    const input = z.object({ path: relativePathSchema, content: z.string().max(1_000_000) }).parse(rawInput);
    const relative = projectRelativePath(root, input.path);
    const target = remotePath(root, relative);
    const fsTarget = remotePath(fsRoot, relative);
    const directory = path.posix.dirname(target);
    const existing = await withSandboxRetry(() =>
      sandbox.process.executeCommand(`test -f ${shellQuote(target)}`, root, undefined, 10),
    );
    const before =
      existing.exitCode === 0
        ? (await withSandboxRetry(() => sandbox.fs.downloadFile(fsTarget))).toString("utf8")
        : null;
    if (enforceBuildStack) {
      assertBuildModeFileChangeAllowed({ path: relative, before, after: input.content, cloudEnabled });
    }
    await withSandboxRetry(() => sandbox.process.executeCommand(`mkdir -p ${shellQuote(directory)}`, root, undefined, 30));
    await withSandboxRetry(() => sandbox.fs.uploadFile(Buffer.from(input.content), fsTarget));
    await upsertProjectFile(project.id, relative, input.content);
    const storageWarnings = enforceBuildStack && cloudEnabled ? detectCloudStorageWarnings(input.content) : [];
    const baseOutput = `Wrote ${Buffer.byteLength(input.content)} bytes to ${input.path}`;
    return {
      output: storageWarnings.length ? `${baseOutput}\n\n${storageWarnings.join("\n")}` : baseOutput,
      summary: `Updated ${relative}`,
      changedPaths: [relative],
      fileChanges: [fileChangeSnapshot(relative, before, input.content)],
    };
  }

  if (name === "edit_file") {
    const input = z
      .object({
        path: relativePathSchema,
        oldText: z.string().min(1).max(500_000),
        newText: z.string().max(500_000),
        replaceAll: z.boolean().optional().default(false),
      })
      .parse(rawInput);
    const relative = projectRelativePath(root, input.path);
    const fsTarget = remotePath(fsRoot, relative);
    const buffer = await withSandboxRetry(() => sandbox.fs.downloadFile(fsTarget));
    if (buffer.length > 1_000_000) throw new Error("This file is too large for a targeted text edit.");
    const before = buffer.toString("utf8");
    const edited = applyExactEdit(before, input.oldText, input.newText, input.replaceAll);
    if (enforceBuildStack) {
      assertBuildModeFileChangeAllowed({ path: relative, before, after: edited.content, cloudEnabled });
    }
    await withSandboxRetry(() => sandbox.fs.uploadFile(Buffer.from(edited.content), fsTarget));
    await upsertProjectFile(project.id, relative, edited.content);
    const storageWarnings = enforceBuildStack && cloudEnabled ? detectCloudStorageWarnings(edited.content) : [];
    const baseOutput = `Replaced ${edited.matches} exact ${edited.matches === 1 ? "match" : "matches"} in ${relative}`;
    return {
      output: storageWarnings.length ? `${baseOutput}\n\n${storageWarnings.join("\n")}` : baseOutput,
      summary: `Edited ${relative}`,
      changedPaths: [relative],
      fileChanges: [fileChangeSnapshot(relative, before, edited.content)],
    };
  }

  if (name === "search_files") {
    const input = z
      .object({
        query: z.string().min(1).max(500),
        directory: relativePathSchema.optional().default(""),
        fileGlob: z.string().min(1).max(200).optional(),
        regex: z.boolean().optional().default(false),
        caseSensitive: z.boolean().optional().default(false),
        maxResults: z.number().int().min(1).max(500).optional().default(100),
      })
      .parse(rawInput);
    const directory = projectRelativePath(root, input.directory);
    const flags = ["-R", "-I", "-n", input.regex ? "-E" : "-F", input.caseSensitive ? "" : "-i"].filter(Boolean).join(" ");
    const include = input.fileGlob ? `--include=${shellQuote(input.fileGlob)}` : "";
    const response = await sandbox.process.executeCommand(
        `grep -H ${flags} ${include} --exclude-dir=node_modules --exclude-dir=.next --exclude-dir=.git --exclude='.env*' -- ${shellQuote(input.query)} ${shellQuote(directory || ".")} | head -n ${input.maxResults}`,
        root,
      undefined,
      45,
    );
    if (![0, 1].includes(response.exitCode)) throw new Error(`Code search failed:\n${response.result.slice(-3000)}`);
    return {
      output: response.result.trim() || "No matches found.",
      summary: `Searched code for “${input.query}”`,
    };
  }

  if (name === "move_file") {
    const input = z.object({ source: relativePathSchema, destination: relativePathSchema }).parse(rawInput);
    const source = projectRelativePath(root, input.source);
    const destination = projectRelativePath(root, input.destination);
    if (!source || !destination || source === destination) throw new Error("Choose two different file paths.");
    const sourcePath = remotePath(fsRoot, source);
    const destinationPath = remotePath(fsRoot, destination);
    const content = textFileContent(await sandbox.fs.downloadFile(sourcePath), source);
    if (enforceBuildStack) {
      assertBuildModeFileChangeAllowed({ path: destination, before: content, after: content, cloudEnabled });
    }
    const destinationCheck = await sandbox.process.executeCommand(
      `test -e ${shellQuote(remotePath(root, destination))}`,
      root,
      undefined,
      10,
    );
    if (destinationCheck.exitCode === 0) {
      throw new Error(`${destination} already exists. Read it and choose an explicit edit instead.`);
    }
    await sandbox.process.executeCommand(
      `mkdir -p ${shellQuote(path.posix.dirname(remotePath(root, destination)))}`,
      root,
      undefined,
      30,
    );
    await sandbox.fs.moveFiles(sourcePath, destinationPath);
    await deleteProjectFile(project.id, source);
    await upsertProjectFile(project.id, destination, content);
    return {
      output: `Moved ${source} to ${destination}`,
      summary: `Moved ${source} → ${destination}`,
      changedPaths: [source, destination],
      fileChanges: [
        fileChangeSnapshot(source, content, null),
        fileChangeSnapshot(destination, null, content),
      ],
    };
  }

  if (name === "delete_file") {
    const input = z.object({ path: relativePathSchema }).parse(rawInput);
    const relative = projectRelativePath(root, input.path);
    if (!relative) throw new Error("A file path is required.");
    if (relative === "public/__cognix_visual_edit.js") {
      throw new Error("This Cognix-managed preview file cannot be deleted.");
    }
    const fsTarget = remotePath(fsRoot, relative);
    const content = textFileContent(await sandbox.fs.downloadFile(fsTarget), relative);
    await sandbox.fs.deleteFile(fsTarget);
    await deleteProjectFile(project.id, relative);
    return {
      output: `Deleted ${relative}`,
      summary: `Deleted ${relative}`,
      changedPaths: [relative],
      fileChanges: [fileChangeSnapshot(relative, content, null)],
    };
  }

  if (name === "run_command") {
    const input = z
      .object({
        command: z.string().min(1).max(20_000),
        directory: relativePathSchema.optional().default(""),
        timeoutSeconds: z.number().int().min(1).max(900).optional().default(180),
        background: z.boolean().optional().default(false),
      })
      .parse(rawInput);
    if (enforceBuildStack) {
      assertBuildModeCommandAllowed(input.command, cloudEnabled);
    }
    const directory = projectRelativePath(root, input.directory);
    const limitsFile = runtimeLimitsPath(root);
    const limitsScript = `const os=require("node:os"),c=os.cpus.bind(os);os.cpus=()=>c().slice(0,1);if(os.availableParallelism)os.availableParallelism=()=>1;`;
    await sandbox.process
      .executeCommand(`printf '%s\\n' ${shellQuote(limitsScript)} > ${shellQuote(limitsFile)}`, root, undefined, 10)
      .catch(() => undefined);
    const boundedNodeOptions = `--max-old-space-size=680 --require=${limitsFile}`;
    if (input.background) {
      const sessionId = `cognix-${project.id.slice(0, 12)}`;
      try {
        await sandbox.process.getSession(sessionId);
      } catch {
        await sandbox.process.createSession(sessionId);
      }
      const logFile = devServerLogPath(root);
      const quotedLog = shellQuote(logFile);
      const response = await sandbox.process.executeSessionCommand(
        sessionId,
        {
          command: `cd ${shellQuote(remotePath(root, directory))} && NODE_OPTIONS=${shellQuote(boundedNodeOptions)} COGNIX_HOSTED_PREVIEW=1 CI=1 NEXT_TELEMETRY_DISABLED=1 ${input.command} 2>&1 | tee -a ${quotedLog}`,
          runAsync: true,
          suppressInputEcho: true,
        },
        30,
      );
      return {
        output: JSON.stringify({ sessionId, commandId: response.cmdId, stdout: response.stdout, stderr: response.stderr }),
        summary: `Started background command: ${input.command.slice(0, 60)}`,
      };
    }
    const commandDirectory = remotePath(root, directory);
    // Free port-3000 server RAM and guarantee that a production build cannot reuse artifacts
    // emitted by `next dev` or an earlier build inside the same sandbox.
    if (enforceBuildStack && isProductionBuildCommand(input.command)) {
      await stopDevelopmentPreview(sandbox, project, root).catch(() => undefined);
      await sandbox.process.executeCommand("rm -rf -- .next", commandDirectory, undefined, 30);
    }
    const response = await sandbox.process.executeCommand(
      input.command,
      commandDirectory,
      { CI: "1", COGNIX_HOSTED_PREVIEW: "1", NEXT_TELEMETRY_DISABLED: "1", NODE_OPTIONS: boundedNodeOptions },
      input.timeoutSeconds,
    );
    return {
      output: JSON.stringify({ exitCode: response.exitCode, output: response.result.slice(-100_000) }),
      summary: response.exitCode === 0 ? `Command completed: ${input.command.slice(0, 60)}` : `Command exited ${response.exitCode}`,
    };
  }

  if (name === "get_process_logs") {
    const input = z
      .object({
        sessionId: z.string().min(1).max(120),
        commandId: z.string().min(1).max(120),
      })
      .parse(rawInput);
    const [command, logs] = await Promise.all([
      sandbox.process.getSessionCommand(input.sessionId, input.commandId),
      sandbox.process.getSessionCommandLogs(input.sessionId, input.commandId),
    ]);
    const output = [logs.stdout, logs.stderr].filter(Boolean).join("\n").slice(-100_000);
    return {
      output: JSON.stringify({ exitCode: command.exitCode, output }),
      summary: command.exitCode == null ? "Background process is running" : `Background process exited ${command.exitCode}`,
    };
  }

  if (name === "list_processes") {
    z.object({}).parse(rawInput);
    const sessions = await sandbox.process.listSessions();
    const output = sessions.map((session) => ({
      sessionId: session.sessionId,
      commands: session.commands?.map((command) => ({
        commandId: command.id,
        command: command.command.slice(0, 500),
        exitCode: command.exitCode,
      })) ?? [],
    }));
    return {
      output: JSON.stringify(output),
      summary: `Listed ${sessions.length} background ${sessions.length === 1 ? "session" : "sessions"}`,
    };
  }

  if (name === "stop_process") {
    const input = z.object({ sessionId: z.string().min(1).max(120) }).parse(rawInput);
    await sandbox.process.deleteSession(input.sessionId);
    return { output: `Stopped ${input.sessionId}`, summary: `Stopped background session ${input.sessionId}` };
  }

  if (name === "inspect_preview") {
    const input = z
      .object({
        routes: z.array(z.string().min(1).max(500).regex(/^\//)).min(1).max(10),
        port: z.number().int().min(1).max(65535).optional().default(3000),
      })
      .parse(rawInput);
    const results = [];
    let htmlRoute: string | undefined;
    for (const route of input.routes) {
      const response = await sandbox.process.executeCommand(
        `curl -sS -i --max-time 12 ${shellQuote(`http://127.0.0.1:${input.port}${route}`)}`,
        root,
        undefined,
        15,
      );
      const status = Number(response.result.match(/^HTTP\/\S+ (\d{3})/)?.[1] ?? 0);
      const html = /^content-type:\s*text\/html/im.test(response.result.split(/\r?\n\r?\n/)[0]);
      if (response.exitCode === 0 && status >= 200 && status < 400 && (html || status >= 300)) {
        if (!htmlRoute || route === "/") htmlRoute = route;
      }
      results.push({
        route,
        html,
        exitCode: response.exitCode,
        status,
        errorPage: html && hasPreviewErrorPage(response.result),
        response: response.result.slice(0, html && status === 200 ? 1800 : 4000),
      });
    }
    const secondary = [...new Set(results.filter(r => r.route !== htmlRoute && r.status >= 200 && r.status < 400 &&
      !r.errorPage && !/^\/(api|_next)(\/|$)/.test(r.route) && /^\/[\w/-]*$/.test(r.route) &&
      (r.status >= 300 || r.html)).map(r => r.route))];
    const budget = 28 + 3 * secondary.length;
    const probe = htmlRoute ? await sandbox.process.executeCommand(
      "timeout " + budget + "s node -e " + shellQuote(browserProbe) + " " + shellQuote("http://127.0.0.1:" + input.port + htmlRoute) +
        " " + shellQuote(JSON.stringify(secondary)),
      root, undefined, budget + 4,
    ).catch(() => null) : null;
    const report = probe?.exitCode === 0 ? parseBrowserProbe(probe.result, secondary) : null;
    // A successful API response is valid for a smoke test, but cannot stand in
    // for a requested page. Redirect destinations are checked in Chromium.
    const failedRoutes = results.flatMap(({ route, status, errorPage, exitCode, html }) => {
      const expectedHtml = !html && status >= 200 && status < 300 && options?.pageRoutes?.includes(route);
      return errorPage || exitCode !== 0 || status < 200 || status >= 400 || expectedHtml
        ? [{ route, status, errorPage, ...(expectedHtml ? { expectedHtml: true } : {}) }]
        : [];
    });
    const browserState = failedRoutes.length || (report && !report.clean) ? "issues" : report ? "clean" : "unavailable";
    return {
      browserVerified: browserState === "clean",
      browserState,
      output: JSON.stringify({
        failedRoutes,
        browser: report ? { route: htmlRoute, ...report } : "HTTP only. Browser unavailable or navigation failed. Disclose unverified rendering.",
        results,
      }),
      summary: browserState === "issues" ? "Preview checks found issues" : report ? "Browser checks passed at three widths" : "Checked preview via HTTP only",
    };
  }

  if (name === "read_preview_console") {
    const input = z
      .object({
        level: z.enum(["all", "error", "warn"]).optional().default("all"),
        source: z.enum(["all", "browser", "network", "server"]).optional().default("all"),
        limit: z.number().int().min(1).max(200).optional().default(80),
        probeRoutes: z.array(z.string().min(1).max(400).regex(/^\//)).max(6).optional(),
      })
      .parse(rawInput ?? {});

    if (input.probeRoutes?.length) {
      for (const route of input.probeRoutes) {
        await sandbox.process
          .executeCommand(
            `curl -sS -o /dev/null --max-time 8 ${shellQuote(`http://127.0.0.1:3000${route}`)} || true`,
            root,
            undefined,
            10,
          )
          .catch(() => undefined);
      }
    }

    const [persisted, runtime] = await Promise.all([
      listProjectConsoleLogs(project.id, input.limit),
      readSandboxRuntimeLogs(project, { maxLines: 160 }),
    ]);

    let entries = persisted;
    if (runtime.serverLogs) {
      const serverErrors = extractServerErrorsFromLog(runtime.serverLogs);
      const fresh = serverErrors.filter(
        (candidate) => !persisted.some((existing) => existing.source === "server" && existing.message === candidate.message),
      );
      if (fresh.length > 0) {
        entries = await appendProjectConsoleLogs(project.id, fresh);
      }
    }

    const filtered = entries
      .filter((entry) => {
        if (input.level === "error") return entry.level === "error";
        if (input.level === "warn") return entry.level === "error" || entry.level === "warn";
        return true;
      })
      .filter((entry) => (input.source === "all" ? true : entry.source === input.source))
      .slice(-input.limit);

    const errorCount = filtered.filter((entry) => entry.level === "error").length;
    const warningCount = filtered.filter((entry) => entry.level === "warn").length;

    return {
      output: JSON.stringify({
        previewHealthy: runtime.previewHealthy,
        previewStatus: runtime.previewStatus,
        errorCount,
        warningCount,
        entries: filtered.map((entry) => ({
          source: entry.source,
          level: entry.level,
          message: entry.message,
          ...(entry.route ? { route: entry.route } : {}),
          ...(entry.statusCode ? { statusCode: entry.statusCode } : {}),
          ...(entry.stack ? { stack: entry.stack.slice(0, 2_000) } : {}),
          ...(entry.repeatCount > 1 ? { repeatCount: entry.repeatCount } : {}),
          createdAt: entry.createdAt,
        })),
        serverLogs: runtime.serverLogs,
      }),
      summary:
        errorCount > 0
          ? `Read preview console (${errorCount} ${errorCount === 1 ? "error" : "errors"})`
          : "Read preview console (no errors)",
    };
  }

  if (name === "web_search") {
    const input = z
      .object({ query: z.string().min(1).max(500), maxResults: z.number().int().min(1).max(10).optional().default(5) })
      .parse(rawInput);
    const search = await fetchPublicText(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(input.query)}`);
    const results: Array<{ title: string; url: string }> = [];
    const pattern = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
    for (const match of search.raw.matchAll(pattern)) {
      let resultUrl = decodeHtml(match[1]);
      try {
        const parsed = new URL(resultUrl, "https://duckduckgo.com");
        resultUrl = parsed.searchParams.get("uddg") ?? parsed.toString();
      } catch {
        continue;
      }
      if (!/^https?:\/\//i.test(resultUrl)) continue;
      results.push({ title: htmlToText(match[2]), url: resultUrl });
      if (results.length >= input.maxResults) break;
    }
    return {
      output: JSON.stringify(results.length ? results : [{ message: "No search results were returned. Try a narrower query." }]),
      summary: `Searched the web for “${input.query}”`,
    };
  }

  if (name === "fetch_url") {
    const input = z.object({ url: z.string().url().max(2_000) }).parse(rawInput);
    const page = await fetchPublicText(input.url);
    return {
      output: JSON.stringify({
        url: page.url,
        status: page.status,
        contentType: page.contentType,
        text: page.text.slice(0, 100_000),
      }),
      summary: `Fetched ${new URL(page.url).hostname}`,
    };
  }

  if (name === "get_preview_url") {
    const input = z.object({ port: z.number().int().min(1).max(65535).optional().default(3000) }).parse(rawInput);
    const health = await getPreviewHealth(sandbox, input.port);
    if (!health.healthy) {
      const reason = health.reachable ? `returned HTTP ${health.status}` : "is not accepting connections";
      throw new Error(`The app ${reason} on port ${input.port}. Read the server logs and fix it before requesting a preview.`);
    }
    const previewUrl = await getPreviewUrl({ ...project, sandboxId: sandbox.id }, input.port);
    if (!previewUrl) throw new Error("Start the app before requesting a preview.");
    return { output: previewUrl, summary: "Server reachable, pending verification", previewUrl };
  }

  throw new Error(`Unknown tool: ${name}`);
}
