import { readFile, readdir } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import { scriptDir, vendorRoot } from "./ai/website-clone";
import { motionComparison, motionSheet } from "./ai/clone-review";
import { behaviorDiff, coverageLimits, evidenceBudget, motionSamples } from "./ai/clone-motion";
import { importCheckScript, parseMissingImports } from "./ai/import-check";
import { contractProbe, parseContracts } from "./ai/project-contracts";
import { browserProbe, parseBrowserProbe } from "./ai/browser-probe";
import { projectAuthOrigins } from "./project-auth-origins";
import { createStarterImage } from "./scaffold/starter-image";
import path from "node:path";
import { CodeLanguage, Daytona, DaytonaNotFoundError, type Sandbox } from "@daytona/sdk";
export type { Sandbox } from "@daytona/sdk";
import { appsDomain, directPreviewUrl, type DomainEnv } from "./domains";
import { redactConsoleSecrets } from "./preview-console";
import type { Project } from "./types";
import { updateProject } from "./store";

export const isDaytonaConfigured = Boolean(process.env.DAYTONA_API_KEY);

/** True when Cognix serves previews and published apps through its own custom preview proxy. */
export function isDirectPreviewProxyConfigured(env: DomainEnv = process.env) {
  return Boolean(appsDomain(env) && env.COGNIX_EDGE_SECRET?.trim());
}

/** Idle minutes before Daytona stops a published sandbox (0 keeps it running continuously). */
export function publishedAutoStopMinutes(env: DomainEnv = process.env) {
  const raw = env.COGNIX_PUBLISHED_AUTOSTOP_MINUTES?.trim();
  if (!raw) return 0;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 1440) return 0;
  return parsed;
}

let client: Daytona | null = null;
const PUBLISHED_PORT = 3001;
const PREVIEW_URL_TTL_SECONDS = 60 * 60;
const PREVIEW_PROXY_VERIFY_ATTEMPTS = 5;
// Reuse a published runtime URL well inside its signed lifetime so visitors always get a fresh-enough link.
const PUBLISHED_URL_REUSE_MS = 45 * 60 * 1000;
// Within this window a cached URL is served without any network check.
const PUBLISHED_URL_RECHECK_MS = 30 * 1000;

type PublishedRuntime = { url: string; issuedAt: number; checkedAt: number };

declare global {
  var __cognixPublishedRuntimes: Map<string, PublishedRuntime> | undefined;
  var __cognixPublishedRuntimeLookups: Map<string, Promise<string | null>> | undefined;
}

const publishedRuntimes = globalThis.__cognixPublishedRuntimes ?? (globalThis.__cognixPublishedRuntimes = new Map());
const publishedRuntimeLookups =
  globalThis.__cognixPublishedRuntimeLookups ?? (globalThis.__cognixPublishedRuntimeLookups = new Map());

const MAX_RUNTIME_CACHE_ENTRIES = 500;

function rememberPublishedRuntime(projectId: string, url: string) {
  if (publishedRuntimes.size >= MAX_RUNTIME_CACHE_ENTRIES && !publishedRuntimes.has(projectId)) {
    const oldest = publishedRuntimes.keys().next().value;
    if (oldest) publishedRuntimes.delete(oldest);
  }
  const now = Date.now();
  publishedRuntimes.set(projectId, { url, issuedAt: now, checkedAt: now });
}

function getClient() {
  if (!process.env.DAYTONA_API_KEY) {
    throw new Error("Sandbox runtime is not configured on this server.");
  }
  if (!client) {
    client = new Daytona({
      apiKey: process.env.DAYTONA_API_KEY,
      apiUrl: process.env.DAYTONA_API_URL,
      target: process.env.DAYTONA_TARGET,
    });
  }
  return client;
}

/** Private, disposable integration fixture. Never attach a customer project or its secrets. */
export async function withReleaseFixture(run: (sandbox: Sandbox) => Promise<void>, starter = false) {
  const sandbox = await getClient().create({
    name: "curator-test-" + crypto.randomUUID().slice(0, 12),
    image: starter ? createStarterImage() : "node:22-bookworm", language: CodeLanguage.TYPESCRIPT, public: false,
    autoStopInterval: 5, autoDeleteInterval: 10,
    labels: { purpose: "release-smoke" },
  }, { timeout: starter ? 600 : 180 });
  try {
    await run(sandbox);
  } finally {
    await sandbox.delete(60);
  }
}

const waking = new Map<string, Promise<void>>();
const transitioning = new Set(["starting", "stopping", "archiving", "resizing", "snapshotting",
  "pending_build", "building_snapshot", "pulling_snapshot", "pausing", "resuming", "creating", "restoring"]);

async function startWhenIdle(sandbox: Sandbox) {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const state = String(sandbox.state);
    if (state === "started") return;
    if (!transitioning.has(state)) {
      try {
        await sandbox.start(Math.ceil((deadline - Date.now()) / 1000));
        return;
      } catch (error) {
        // The preview server and Temporal worker can race across processes.
        if (!(error instanceof Error && /state change in progress|already start(?:ed|ing)/i.test(error.message))) throw error;
      }
    }
    await new Promise(resolve => setTimeout(resolve, 1500));
    await sandbox.refreshData();
  }
  throw new Error("Workspace is still changing state. Wait a moment and retry the build.");
}

export async function wakeSandbox(sandbox: Sandbox) {
  if (String(sandbox.state) === "started") return;
  const pending = waking.get(sandbox.id);
  if (pending) {
    await pending;
    await sandbox.refreshData();
    if (String(sandbox.state) === "started") return;
    return wakeSandbox(sandbox);
  }
  const job = startWhenIdle(sandbox);
  waking.set(sandbox.id, job);
  try {
    await job;
  } finally {
    waking.delete(sandbox.id);
  }
}

export async function getSandbox(project: Project): Promise<Sandbox | null> {
  if (!project.sandboxId) return null;
  const sandbox = await getClient().get(project.sandboxId);
  await wakeSandbox(sandbox);
  return sandbox;
}

export async function ensureSandbox(project: Project, options: { useStarterImage?: boolean } = {}): Promise<{ sandbox: Sandbox; project: Project }> {
  const existing = await getSandbox(project);
  if (existing) {
    const updated = await updateProject(project.id, project.ownerId, { status: "building" });
    return { sandbox: existing, project: updated ?? { ...project, status: "building" } };
  }

  const baseCreateParams = {
    name: `cognix-${project.id.slice(0, 8)}`,
    image: options.useStarterImage ? createStarterImage() : "node:22-bookworm",
    language: CodeLanguage.TYPESCRIPT,
    public: !isDirectPreviewProxyConfigured(),
    // Unpublished preview sandboxes sleep quickly when Curator is closed; publishing configures the live lifecycle.
    autoStopInterval: 5,
    autoArchiveInterval: 1440,
    labels: { app: "cognix", projectId: project.id },
    envVars: { CI: "1", NEXT_TELEMETRY_DISABLED: "1", COGNIX_HOSTED_PREVIEW: "1" },
  };

  let sandbox: Sandbox;
  try {
    sandbox = await getClient().create(
      {
        ...baseCreateParams,
        resources: { cpu: 2, memory: 2, disk: 5 },
      },
      { timeout: options.useStarterImage ? 600 : 180 },
    );
  } catch {
    // Fall back cleanly if the Daytona organization/runner enforces default 1 CPU / 1 GiB tier limits.
    sandbox = await getClient().create(baseCreateParams, { timeout: options.useStarterImage ? 600 : 180 });
  }

  const updated = await updateProject(project.id, project.ownerId, {
    sandboxId: sandbox.id,
    status: "building",
  });
  return { sandbox, project: updated ?? { ...project, sandboxId: sandbox.id, status: "building" } };
}

export async function getProjectRoot(sandbox: Sandbox) {
  const workDir = (await sandbox.getWorkDir()) ?? (await sandbox.getUserHomeDir()) ?? "/home/daytona";
  return `${workDir.replace(/\/$/, "")}/app`;
}

// Daytona's filesystem API resolves relative paths from the sandbox WORKDIR,
// while process commands use normal absolute paths inside the sandbox.
export function getProjectFsRoot() {
  return "app";
}

/** Only reuse a build while its Next artifact and workspace file metadata still match. */
export async function nextBuildRevision(sandbox: Sandbox, root: string) {
  const result = await sandbox.process.executeCommand(
    "bash -o pipefail -c " + shellQuote(
      "test -s .next/BUILD_ID && { cat .next/BUILD_ID && find . -type d \\( -name .git -o -name node_modules -o -name .next \\) -prune -o -type f ! -name '.cognix-*' -printf '%p:%s:%T@:%C@\\0'; } | sort -z | sha256sum",
    ), root, undefined, 10,
  ).catch(() => null);
  return result?.exitCode === 0 ? result.result.match(/^[a-f0-9]{64}\b/)?.[0] ?? null : null;
}

function shellQuote(value: string) {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

/** Persistent dev-server log stored outside the project root so git/export/tar never include it. */
export function devServerLogPath(root: string) {
  return path.posix.join(path.posix.dirname(root), ".cognix-dev-server.log");
}

/** Sandbox worker-cap preload stored outside the project root so Next.js/Turbopack never OOMs on host CPU counts. */
export function runtimeLimitsPath(root: string) {
  return path.posix.join(path.posix.dirname(root), ".cognix-runtime-limits.cjs");
}

/**
 * Builds a bounded, auto-restarting preview server command on `port` (default 3000).
 * When `.next/BUILD_ID` exists (after `npm run build`), serves `npm run start` (~280 MB RAM, instant SSR/API
 * with zero compilation OOMs even on 1 GiB sandboxes); otherwise falls back to bounded `npm run dev`.
 */
export function buildDevServerCommand(root: string, port = 3000) {
  const logFile = devServerLogPath(root);
  const limitsFile = runtimeLimitsPath(root);
  const quotedLog = shellQuote(logFile);
  const quotedTmp = shellQuote(`${logFile}.tmp`);
  const quotedLimits = shellQuote(limitsFile);
  const limitsScript = `const os=require("node:os"),c=os.cpus.bind(os);os.cpus=()=>c().slice(0,1);if(os.availableParallelism)os.availableParallelism=()=>1;`;
  const runLoop = [
    `while true; do`,
    `if [ -f .next/BUILD_ID ] && node -e 'const p=require("./package.json");process.exit(p.scripts&&p.scripts.start?0:1)' 2>/dev/null; then`,
    `NODE_OPTIONS="--max-old-space-size=512 --require=${limitsFile}" COGNIX_HOSTED_PREVIEW=1 CI=1 NEXT_TELEMETRY_DISABLED=1 PORT=${port} HOSTNAME=0.0.0.0 npm run start -- --hostname 0.0.0.0 --port ${port};`,
    `else`,
    `NODE_OPTIONS="--max-old-space-size=600 --require=${limitsFile}" COGNIX_HOSTED_PREVIEW=1 CI=1 NEXT_TELEMETRY_DISABLED=1 npm run dev -- --hostname 0.0.0.0 --port ${port};`,
    `fi;`,
    `sleep 1;`,
    `done`,
  ].join(" ");
  return [
    `cd ${shellQuote(root)}`,
    `printf '%s\\n' ${shellQuote(limitsScript)} > ${quotedLimits}`,
    `if [ -f ${quotedLog} ] && [ "$(wc -c < ${quotedLog} 2>/dev/null || echo 0)" -gt 524288 ]; then tail -c 200000 ${quotedLog} > ${quotedTmp} && mv ${quotedTmp} ${quotedLog}; fi`,
    `(${runLoop}) 2>&1 | tee -a ${quotedLog}`,
  ].join(" && ");
}

// A dev server can still serve the empty starter or a streamed error with HTTP 200
// while Next recompiles the first page. Keep HTML inside the sandbox.
export async function inspectProjectContracts(sandbox: Sandbox, root: string) {
  const result = await sandbox.process.executeCommand(
    "test -f tsconfig.json && test -d node_modules/typescript && timeout 10s node --max-old-space-size=512 -e " +
      shellQuote(contractProbe), root, undefined, 13,
  );
  return result.exitCode === 0 ? parseContracts(result.result) : null;
}

export async function checkLocalImports(sandbox: Sandbox, root: string, paths: ReadonlySet<string>) {
  const files = [...paths].filter(file => /^src\/[\w/()[\].-]+\.[jt]sx?$/.test(file) &&
    file.length <= 240 && !file.split("/").includes("..")).slice(-32);
  if (!files.length) return [];
  const check = await sandbox.process.executeCommand(
    "timeout 6s node -e " + shellQuote(importCheckScript) + " " + shellQuote(JSON.stringify(files)),
    root, undefined, 8,
  );
  return check.exitCode === 0 ? parseMissingImports(check.result) : [];
}

export async function hasGeneratedHomepage(sandbox: Sandbox) {
  const check = String.raw`
    (async () => {
      const signal = AbortSignal.timeout(6000);
      for (let i = 0; i < 2; i++) {
        const res = await fetch("http://127.0.0.1:3000/", { signal, redirect: "manual" });
        if (res.status !== 200 || !res.headers.get("content-type")?.includes("text/html")) return;
        const html = await res.text();
        const body = html.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i)?.[1] ?? "";
        const markup = body.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, "");
        if (/__next_error__|NEXT_HTTP_ERROR_FALLBACK|Application error: a client-side exception/.test(markup)) return;
        if (markup.replace(/<[^>]+>/g, "").trim() || /<(img|svg|video|canvas)\b/i.test(markup)) {
          console.log("PAGE_READY");
          return;
        }
        if (!i) await new Promise(resolve => setTimeout(resolve, 350));
      }
    })().catch(() => {});
  `;
  const result = await sandbox.process.executeCommand(
    "node -e " + shellQuote(check), await getProjectRoot(sandbox), undefined, 8,
  );
  return result.exitCode === 0 && result.result.trim() === "PAGE_READY";
}

export async function getPreviewHealth(sandbox: Sandbox, port = 3000) {
  const root = await getProjectRoot(sandbox);
  const response = await sandbox.process.executeCommand(
    `status=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 8 http://127.0.0.1:${port}/ || true); printf 'COGNIX_HTTP_%s' "$status"`,
    root,
    undefined,
    12,
  );
  const status = response.result.match(/COGNIX_HTTP_(\d{3})/)?.[1] ?? "000";
  return {
    healthy: isHealthyPreviewStatus(Number(status)),
    reachable: status !== "000",
    status,
  };
}

export function isHealthyPreviewStatus(status: number) {
  return status >= 200 && status < 400;
}

async function getVerifiedSignedPreviewUrl(sandbox: Sandbox, port: number) {
  for (let attempt = 0; attempt < PREVIEW_PROXY_VERIFY_ATTEMPTS; attempt += 1) {
    const preview = await sandbox.getSignedPreviewUrl(port, PREVIEW_URL_TTL_SECONDS);
    if (await isPreviewUrlHealthy(preview.url)) return preview.url;
    if (attempt < PREVIEW_PROXY_VERIFY_ATTEMPTS - 1) {
      await new Promise((resolve) => setTimeout(resolve, 800 * (attempt + 1)));
    }
  }
  return null;
}

async function isPreviewUrlHealthy(url: string, timeoutMs = 8_000) {
  try {
    const response = await fetch(url, {
      cache: "no-store",
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        "X-Daytona-Skip-Preview-Warning": "true",
        "X-Daytona-Skip-Last-Activity-Update": "true",
      },
    });
    await response.body?.cancel();
    return isHealthyPreviewStatus(response.status);
  } catch {
    // Daytona's external preview proxy can trail the local port by a few seconds.
    return false;
  }
}

export async function writeProjectEnvFiles(sandbox: Sandbox, project: Project, root: string, releaseRoot?: string) {
  const { getDecryptedSecrets, upsertSecret, listProjectDomains } = await import("./store");
  const { renderEnvFile } = await import("./env-files");
  const { rewriteLegacyBucketlineUrl } = await import("./cloud/bucketline");
  const { deriveServerActionsEncryptionKey } = await import("./secrets-crypto");

  const secrets = await getDecryptedSecrets(project.id);
  const effectiveSecrets = { ...secrets };
  if (project.mode !== "security" && !effectiveSecrets.NEXT_SERVER_ACTIONS_ENCRYPTION_KEY) {
    effectiveSecrets.NEXT_SERVER_ACTIONS_ENCRYPTION_KEY = deriveServerActionsEncryptionKey(project.id);
  }
  for (const [key, value] of Object.entries(effectiveSecrets)) {
    const migrated = rewriteLegacyBucketlineUrl(value);
    if (migrated !== value) {
      effectiveSecrets[key] = migrated;
      void upsertSecret(project.id, key, migrated, "cloud").catch(() => undefined);
    }
  }
  if (project.mode !== "security" && effectiveSecrets.BETTER_AUTH_SECRET && !effectiveSecrets.BETTER_AUTH_URL) {
    const previewOrigin = directPreviewUrl(project.id);
    if (previewOrigin) {
      effectiveSecrets.BETTER_AUTH_URL = previewOrigin;
    }
  }
  if (project.mode !== "security" && effectiveSecrets.BETTER_AUTH_SECRET) {
    const domains = project.publishedAt ? await listProjectDomains(project.id) : [];
    effectiveSecrets.COGNIX_AUTH_ORIGINS = projectAuthOrigins(project, domains, effectiveSecrets.BETTER_AUTH_URL);
  }
  const secretKeys = Object.keys(effectiveSecrets);
  const envContent = renderEnvFile(effectiveSecrets);

  if (releaseRoot) {
    const file = path.posix.join(releaseRoot, ".env.local");
    await sandbox.fs.uploadFile(Buffer.from(envContent), path.posix.relative(path.posix.dirname(root), file));
    const chmod = await sandbox.process.executeCommand(`chmod 600 ${shellQuote(file)}`, root, undefined, 10);
    if (chmod.exitCode !== 0) throw new Error("Could not secure the release environment. Retry publishing.");
    return { secretCount: secretKeys.length };
  }

  if (project.mode === "security") {
    // Security mode works on the user's own repository: keep secrets outside it, so they never show up as a change
    // to push, and never touch the repository's .gitignore or its own .env files.
    const outsideAbsPath = `${path.posix.dirname(root)}/.cognix-env`;
    await sandbox.fs.uploadFile(Buffer.from(envContent), ".cognix-env");
    await sandbox.process.executeCommand(`chmod 600 ${shellQuote(outsideAbsPath)}`, path.posix.dirname(root), undefined, 10);
    return { secretCount: secretKeys.length };
  }

  await sandbox.process.executeCommand("mkdir -p app", path.posix.dirname(root), undefined, 15);
  const fsEnvPath = `${getProjectFsRoot()}/.env.local`;
  const absEnvPath = `${root}/.env.local`;
  await sandbox.fs.uploadFile(Buffer.from(envContent), fsEnvPath);
  await sandbox.process.executeCommand(`chmod 600 ${shellQuote(absEnvPath)}`, root, undefined, 10);
  await sandbox.process.executeCommand(
    `touch .gitignore && (grep -q '^\\.env\\*$' .gitignore || echo '.env*' >> .gitignore)`,
    root,
    undefined,
    10,
  );

  // If a published production copy exists, keep its `.env.local` in sync too.
  const currentPublishedDir = publishedPaths(project, root).current;
  await sandbox.process
    .executeCommand(
      `if [ -d ${shellQuote(currentPublishedDir)} ]; then cp -f ${shellQuote(absEnvPath)} ${shellQuote(`${currentPublishedDir}/.env.local`)} && chmod 600 ${shellQuote(`${currentPublishedDir}/.env.local`)}; fi`,
      root,
      undefined,
      10,
    )
    .catch(() => undefined);

  return { secretCount: secretKeys.length };
}

async function ensureDevServerHealthy(sandbox: Sandbox, project: Project, port = 3000) {
  let health = await getPreviewHealth(sandbox, port);
  if (!health.healthy && !health.reachable) {
    const root = await getProjectRoot(sandbox);
    const packageCheck = await sandbox.process.executeCommand("test -f package.json", root, undefined, 10);
    if (packageCheck.exitCode !== 0) return false;

    if (project.mode !== "security") {
      await writeProjectEnvFiles(sandbox, project, root).catch(() => undefined);
    }

    const dependencyCheck = await sandbox.process.executeCommand(
      "test -d node_modules && if [ -f tsconfig.json ]; then node -e \"require.resolve('typescript/package.json'); require.resolve('@types/node/package.json'); require.resolve('@types/react/package.json'); require.resolve('@types/react-dom/package.json')\"; else true; fi",
      root,
      undefined,
      20,
    );
    if (dependencyCheck.exitCode !== 0) {
      const install = await sandbox.process.executeCommand(
        "npm install --include=dev --no-audit --no-fund",
        root,
        { CI: "1" },
        360,
      );
      if (install.exitCode !== 0) return false;
    }

    const sessionId = `cognix-preview-${project.id.slice(0, 12)}`;
    let hasActiveCommand = false;
    try {
      const session = await sandbox.process.getSession(sessionId);
      hasActiveCommand = session.commands?.some((command) => command.exitCode == null) ?? false;
    } catch {
      await sandbox.process.createSession(sessionId);
    }
    if (!hasActiveCommand) {
      await sandbox.process.executeSessionCommand(
        sessionId,
        {
          command: buildDevServerCommand(root, port),
          runAsync: true,
          suppressInputEcho: true,
        },
        30,
      );
    }

    await sandbox.process.executeCommand(
      `for i in $(seq 1 60); do status=$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 http://127.0.0.1:${port}/ || true); case "$status" in 2*|3*) exit 0 ;; esac; sleep 2; done; exit 1`,
      root,
      undefined,
      130,
    );
    health = await getPreviewHealth(sandbox, port);
  }
  return health.healthy;
}

export async function getPreviewUrl(project: Project, port = 3000) {
  const sandbox = await getSandbox(project);
  if (!sandbox) return null;
  const health = await getPreviewHealth(sandbox, port);
  if (!health.healthy) return null;
  if (port === 3000 && isDirectPreviewProxyConfigured()) {
    const directUrl = directPreviewUrl(project.id);
    if (directUrl) {
      const target = await verifyPortProxyTarget(sandbox, port);
      if (!target) return null;
      rememberPreviewProxyTarget(project.id, target);
      return directUrl;
    }
  }
  return getVerifiedSignedPreviewUrl(sandbox, port);
}

// HTTP reachability alone cannot distinguish a blank starter from a working app.
export async function renderedHomepage(sandbox: Sandbox, root: string) {
  const result = await sandbox.process.executeCommand(
    "timeout 28s node -e " + shellQuote(browserProbe) + " http://127.0.0.1:3000/",
    root, undefined, 32,
  );
  return result.exitCode === 0 && parseBrowserProbe(result.result)?.clean === true;
}

export async function ensurePreviewUrl(project: Project, port = 3000) {
  if (port === 3000 && project.status === "error" && !project.previewUrl) return null;
  const sandbox = await getSandbox(project);
  if (!sandbox) return null;
  if (port === 3000 && project.status === "error" && !(await getPreviewHealth(sandbox)).healthy) {
    if (!await recoverVerifiedPreview(sandbox, project, await getProjectRoot(sandbox))) return null;
  }
  const healthy = await ensureDevServerHealthy(sandbox, project, port);
  if (!healthy) return null;
  if (port === 3000 && (project.status === "building" || !await hasGeneratedHomepage(sandbox)) &&
      !await renderedHomepage(sandbox, await getProjectRoot(sandbox))) return null;

  let url: string | null = null;
  if (port === 3000 && isDirectPreviewProxyConfigured()) {
    const directUrl = directPreviewUrl(project.id);
    if (directUrl) {
      const target = await verifyPortProxyTarget(sandbox, port);
      if (target) {
        rememberPreviewProxyTarget(project.id, target);
        url = directUrl;
      }
    }
  }
  if (!url) {
    url = await getVerifiedSignedPreviewUrl(sandbox, port);
  }
  // Reconnects are read-only. A slow GET must not overwrite a newer checkpoint.
  return url;
}

export function clonePublishedDependenciesCommand(sourceNodeModules: string, targetNodeModules: string) {
  const source = shellQuote(sourceNodeModules);
  const target = shellQuote(targetNodeModules);
  return [
    `test -d ${source}`,
    `if ! cp -al ${source} ${target}; then rm -rf ${target} && ln -s ${source} ${target}; fi`,
  ].join(" && ");
}

export const publishedBuildLimitsSource = [
  `const os = require("node:os");`,
  `const detectedCpus = os.cpus.bind(os);`,
  `os.cpus = () => detectedCpus().slice(0, 1);`,
  `if (typeof os.availableParallelism === "function") os.availableParallelism = () => 1;`,
  "",
].join("\n");

function publishedPaths(project: Project, root: string) {
  const base = path.posix.join(path.posix.dirname(root), `.cognix-published-${project.id}`);
  return {
    base,
    current: path.posix.join(base, "current"),
    previous: path.posix.join(base, "previous"),
    staging: path.posix.join(base, `staging-${Date.now()}`),
  };
}

function publishedSessionId(project: Project) {
  return `cognix-published-${project.id.slice(0, 12)}`;
}

function developmentSessionIds(project: Project) {
  const suffix = project.id.slice(0, 12);
  return [`cognix-${suffix}`, `cognix-preview-${suffix}`];
}

async function pauseDevelopmentPreview(sandbox: Sandbox, project: Project, root: string) {
  const health = await getPreviewHealth(sandbox, 3000);
  for (const sessionId of developmentSessionIds(project)) {
    await sandbox.process.deleteSession(sessionId).catch(() => undefined);
  }
  if (health.reachable) {
    await sandbox.process.executeCommand(
      "if command -v fuser >/dev/null 2>&1; then fuser -k 3000/tcp >/dev/null 2>&1 || true; else pkill -f '[n]ext (dev|start).*--port 3000( |$)' >/dev/null 2>&1 || true; fi",
      root,
      undefined,
      20,
    );
  }
  return health.reachable;
}

async function resumeDevelopmentPreview(sandbox: Sandbox, project: Project, root: string) {
  const sessionId = `cognix-preview-${project.id.slice(0, 12)}`;
  await sandbox.process.deleteSession(sessionId).catch(() => undefined);
  await sandbox.process.createSession(sessionId);
  await sandbox.process.executeSessionCommand(
    sessionId,
    {
      command: buildDevServerCommand(root, 3000),
      runAsync: true,
      suppressInputEcho: true,
    },
    30,
  );
  const wait = await sandbox.process.executeCommand(
    "for i in $(seq 1 60); do status=$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 http://127.0.0.1:3000/ || true); case \"$status\" in 2*|3*) exit 0 ;; esac; sleep 1; done; exit 1",
    root,
    undefined,
    70,
  );
  if (wait.exitCode !== 0) throw new Error("The preview did not become healthy. Check the server logs and retry.");
}

// A previous URL still points at the mutable workspace. Keep a separate copy
// outside app/ and the publish directories, including its own dependencies.
export function verifiedSnapshotCommand(stage: string) {
  const dest = shellQuote(stage);
  return [
    "set -e -o pipefail",
    "test -s .next/BUILD_ID && test -d node_modules || exit 1",
    "mkdir -m 700 -- " + dest,
    "tar --exclude='./.next/cache' --exclude='./.next/dev' --exclude='./node_modules' --exclude='./.git' --exclude='./.env*' --exclude='./.cognix-*' -cf - . | tar -xf - -C " + dest,
    "cp -a --reflink=auto node_modules " + dest + "/node_modules",
    "test -s " + dest + "/.next/BUILD_ID",
    "rm -rf -- ../.curator-prior",
    "if test -d ../.curator-verified; then mv -T ../.curator-verified ../.curator-prior; fi",
    "mv -T " + dest + " ../.curator-verified || { mv -T ../.curator-prior ../.curator-verified; exit 1; }",
    "rm -rf -- ../.curator-prior",
  ].join("\n");
}

export async function saveVerifiedPreview(sandbox: Sandbox, root: string) {
  const stage = "../.curator-stage-" + crypto.randomUUID();
  const script = verifiedSnapshotCommand(stage);
  const result = await sandbox.process.executeCommand("bash -c " + shellQuote(script), root, undefined, 90);
  if (result.exitCode !== 0) {
    await sandbox.process.executeCommand("rm -rf -- " + shellQuote(stage), root, undefined, 15);
    return false;
  }
  return true;
}

export async function recoverVerifiedPreview(sandbox: Sandbox, project: Project, root: string) {
  const saved = path.posix.join(path.posix.dirname(root), ".curator-verified");
  const exists = await sandbox.process.executeCommand("test -s ../.curator-verified/.next/BUILD_ID", root, undefined, 5);
  if (exists.exitCode !== 0) return false;
  await writeProjectEnvFiles(sandbox, project, root, saved);
  const marker = await sandbox.process.executeCommand("touch ../.curator-recovered", root, undefined, 5);
  if (marker.exitCode !== 0) return false;
  await restartDevelopmentPreview(sandbox, project, saved);
  return renderedHomepage(sandbox, saved);
}

export async function leaveRecoveredPreview(sandbox: Sandbox, project: Project, root: string) {
  const marker = await sandbox.process.executeCommand("test -f ../.curator-recovered", root, undefined, 5);
  if (marker.exitCode !== 0) return;
  await stopDevelopmentPreview(sandbox, project, root);
  await sandbox.process.executeCommand("rm -f ../.curator-recovered", root, undefined, 5);
}

export async function shutdownDevelopmentPreview(project: Project): Promise<{ stoppedSandbox: boolean; pausedServer: boolean }> {
  if (!isDaytonaConfigured || !project.sandboxId) {
    return { stoppedSandbox: false, pausedServer: false };
  }
  previewProxyTargets.delete(project.id);
  try {
    const sandbox = await getClient().get(project.sandboxId);
    if (String(sandbox.state) !== "started") {
      return { stoppedSandbox: false, pausedServer: false };
    }
    const root = await getProjectRoot(sandbox).catch(() => "/home/daytona/app");
    const pausedServer = await pauseDevelopmentPreview(sandbox, project, root).catch(() => false);
    // Keep the container alive when the project is published so the published port-3001 release stays available.
    if (!project.publishedAt) {
      await sandbox.stop(30).catch(() => undefined);
      return { stoppedSandbox: true, pausedServer };
    }
    return { stoppedSandbox: false, pausedServer };
  } catch {
    return { stoppedSandbox: false, pausedServer: false };
  }
}

async function stopPublishedSession(sandbox: Sandbox, project: Project) {
  await sandbox.process.deleteSession(publishedSessionId(project)).catch(() => undefined);
}

async function startPublishedProcess(sandbox: Sandbox, project: Project, productionRoot: string, command: string) {
  const sessionId = publishedSessionId(project);
  await stopPublishedSession(sandbox, project);
  await sandbox.process.createSession(sessionId);
  const started = await sandbox.process.executeSessionCommand(
    sessionId,
    {
      command: `cd ${shellQuote(productionRoot)} && ${command}`,
      runAsync: true,
      suppressInputEcho: true,
    },
    30,
  );
  const wait = await sandbox.process.executeCommand(
    `for i in $(seq 1 60); do status=$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 http://127.0.0.1:${PUBLISHED_PORT}/ || true); case "$status" in 2*|3*) exit 0 ;; esac; sleep 2; done; exit 1`,
    productionRoot,
    undefined,
    130,
  );
  if (wait.exitCode !== 0) {
    const logs = await sandbox.process.getSessionCommandLogs(sessionId, started.cmdId).catch(() => null);
    const output = [logs?.stdout, logs?.stderr, logs?.output].filter(Boolean).join("\n").slice(-5000);
    throw new Error(`The published server did not become healthy:\n${output || "No server output was captured."}`);
  }
}

async function publishedStartCommand(sandbox: Sandbox, targetRoot: string) {
  const pkgResult = await sandbox.process.executeCommand(
    `cat ${shellQuote(`${targetRoot}/package.json`)}`,
    targetRoot,
    undefined,
    10,
  );
  if (pkgResult.exitCode !== 0) {
    throw new Error("Could not read package.json for the published release.");
  }
  const packageJson = JSON.parse(pkgResult.result) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    scripts?: Record<string, string>;
  };
  const scripts = packageJson.scripts ?? {};
  if (scripts.start) {
    const isNext = Boolean(packageJson.dependencies?.next || packageJson.devDependencies?.next);
    return isNext
      ? `COGNIX_HOSTED_PREVIEW=1 PORT=${PUBLISHED_PORT} HOSTNAME=0.0.0.0 npm run start -- --hostname 0.0.0.0 --port ${PUBLISHED_PORT}`
      : `COGNIX_HOSTED_PREVIEW=1 PORT=${PUBLISHED_PORT} HOST=0.0.0.0 npm run start`;
  }
  if (scripts.preview) return `COGNIX_HOSTED_PREVIEW=1 npm run preview -- --host 0.0.0.0 --port ${PUBLISHED_PORT}`;
  throw new Error("The generated app needs a production `start` or `preview` script before it can be published.");
}

async function configurePublishedLifecycle(sandbox: Sandbox) {
  const autoStop = publishedAutoStopMinutes();
  await sandbox.setAutostopInterval(autoStop);
  await sandbox.setAutoArchiveInterval(autoStop > 0 ? 1440 : 0);
  await sandbox.setAutoDeleteInterval(-1);
  await sandbox.refreshData();
  if (sandbox.autoStopInterval !== autoStop) {
    throw new Error("Could not apply the auto-stop interval for the published sandbox.");
  }
  if (sandbox.autoDeleteInterval !== -1) {
    throw new Error("Could not disable auto-delete for the published sandbox.");
  }
}

/** Promote on the same filesystem. Keep the last good directory through every health check. */
export async function activateCandidate<T>(options: {
  sandbox: Sandbox;
  root: string;
  current: string;
  candidate: string;
  previous: string;
  hadCurrent: boolean;
  stop: () => Promise<unknown>;
  start: (rollback: boolean) => Promise<T>;
}) {
  const { sandbox, root, current, candidate, previous, hadCurrent, stop, start } = options;
  const move = async (from: string, to: string) => {
    const result = await sandbox.process.executeCommand(
      `test ! -e ${shellQuote(to)} && mv -- ${shellQuote(from)} ${shellQuote(to)}`, root, undefined, 60,
    );
    if (result.exitCode !== 0) throw new Error("Release directory switch failed. Check available disk space and retry.");
  };
  await stop();
  let backedUp = false;
  let activated = false;
  try {
    if (hadCurrent) {
      await move(current, previous);
      backedUp = true;
    }
    await move(candidate, current);
    activated = true;
    return await start(false);
  } catch (failure) {
    try {
      if (activated) {
        await stop();
        await move(current, candidate);
      }
      if (backedUp) await move(previous, current);
      if (hadCurrent) await start(true);
    } catch (rollbackError) {
      throw new AggregateError([failure, rollbackError], "Release and rollback failed. Check the saved previous release before retrying.");
    }
    throw failure;
  }
}

export async function deployPublishedApp(project: Project, slug = project.publishSlug) {
  const sandbox = await getSandbox(project);
  if (!sandbox) throw new Error("Build the app before publishing it.");
  const root = await getProjectRoot(sandbox);
  const paths = publishedPaths(project, root);
  const resumePreview = await pauseDevelopmentPreview(sandbox, project, root);
  try {
    const sourcePackage = await sandbox.process.executeCommand("test -f package.json", root, undefined, 10);
    if (sourcePackage.exitCode !== 0) throw new Error("The project is missing package.json.");

    const sourceNodeModules = path.posix.join(root, "node_modules");
    const stagingNodeModules = path.posix.join(paths.staging, "node_modules");
    const prepare = await sandbox.process.executeCommand(
      [
        `mkdir -p ${shellQuote(paths.base)}`,
        `find ${shellQuote(paths.base)} -mindepth 1 -maxdepth 1 -type d -name 'staging-*' -exec rm -rf -- {} +`,
        `mkdir -p ${shellQuote(paths.staging)}`,
        `tar --warning=no-file-changed --ignore-failed-read --exclude='./node_modules' --exclude='./.next' --exclude='./.git' --exclude='./.cognix-*' --exclude='./uploads' -cf - . | tar -xf - -C ${shellQuote(paths.staging)}`,
        clonePublishedDependenciesCommand(sourceNodeModules, stagingNodeModules),
      ].join(" && "),
      root,
      undefined,
      180,
    );
    if (prepare.exitCode !== 0) {
      await sandbox.process.executeCommand(`rm -rf ${shellQuote(paths.staging)}`, root, undefined, 60);
      throw new Error(
        `Could not prepare the production release from the verified workspace dependencies:\n${prepare.result.slice(-5000)}`,
      );
    }

    if (slug && project.mode !== "security") {
      await writeProjectEnvFiles(sandbox, { ...project, publishSlug: slug, publishedAt: new Date().toISOString() }, root, paths.staging);
    }
    const buildLimitsPath = path.posix.join(paths.staging, ".cognix-build-limits.cjs");
    const relativeBuildLimitsPath = path.posix.relative(path.posix.dirname(root), buildLimitsPath);
    await sandbox.fs.uploadFile(Buffer.from(publishedBuildLimitsSource), relativeBuildLimitsPath);
    const build = await sandbox.process.executeCommand(
      "npm run build",
      paths.staging,
      {
        CI: "1",
        COGNIX_HOSTED_PREVIEW: "1",
        NEXT_TELEMETRY_DISABLED: "1",
        NODE_OPTIONS: `--max-old-space-size=512 --require=${buildLimitsPath}`,
      },
      600,
    );
    if (build.exitCode !== 0) {
      await sandbox.process.executeCommand(`rm -rf ${shellQuote(paths.staging)}`, root, undefined, 60);
      throw new Error(`The production build failed:\n${build.result.slice(-6000)}`);
    }
    const command = await publishedStartCommand(sandbox, paths.staging);

    const currentCheck = await sandbox.process.executeCommand(
      `test -d ${shellQuote(paths.current)}`,
      root,
      undefined,
      10,
    );
    const hadCurrent = currentCheck.exitCode === 0;
    const rollbackPath = paths.staging.replace("/staging-", "/rollback-");
    const runtimeUrl = await activateCandidate({
      sandbox, root, current: paths.current, previous: rollbackPath, candidate: paths.staging, hadCurrent,
      stop: async () => {
        publishedRuntimes.delete(project.id);
        forgetPublishedProxyTarget(project.id);
        await stopPublishedSession(sandbox, project);
      },
      start: async rollback => {
        const startCommand = rollback ? await publishedStartCommand(sandbox, paths.current) : command;
        await startPublishedProcess(sandbox, project, paths.current, startCommand);
        if (!rollback) await configurePublishedLifecycle(sandbox);
        const url = await getVerifiedSignedPreviewUrl(sandbox, PUBLISHED_PORT);
        if (!url) throw new Error("The production server started, but its public proxy did not become ready.");
        rememberPublishedRuntime(project.id, url);
        return url;
      },
    });
    if (hadCurrent) {
      await sandbox.process.executeCommand(
        `rm -rf -- ${shellQuote(paths.previous)} && mv -- ${shellQuote(rollbackPath)} ${shellQuote(paths.previous)}`,
        root, undefined, 60,
      ).catch(() => undefined);
    }
    return { runtimeUrl, port: PUBLISHED_PORT };
  } finally {
    if (resumePreview) {
      await resumeDevelopmentPreview(sandbox, project, root).catch(() => undefined);
    }
  }
}

/**
 * Returns a verified URL for the published production server.
 * Hot path: a recently verified URL is reused, and concurrent visitors share one lookup,
 * so a page view normally costs no Daytona API calls.
 */
export async function getPublishedAppRuntimeUrl(project: Project) {
  const cached = publishedRuntimes.get(project.id);
  if (cached && Date.now() - cached.issuedAt < PUBLISHED_URL_REUSE_MS) {
    if (Date.now() - cached.checkedAt < PUBLISHED_URL_RECHECK_MS) return cached.url;
    if (await isPreviewUrlHealthy(cached.url, 5_000)) {
      cached.checkedAt = Date.now();
      return cached.url;
    }
  }
  publishedRuntimes.delete(project.id);

  let lookup = publishedRuntimeLookups.get(project.id);
  if (!lookup) {
    lookup = resolvePublishedAppRuntimeUrl(project)
      .then((url) => {
        if (url) rememberPublishedRuntime(project.id, url);
        return url;
      })
      .finally(() => publishedRuntimeLookups.delete(project.id));
    publishedRuntimeLookups.set(project.id, lookup);
  }
  return lookup;
}

/** Starts the sandbox and the saved production server if needed. Returns null when there is no release to serve. */
async function ensurePublishedRuntime(project: Project) {
  const sandbox = await getSandbox(project);
  if (!sandbox) return null;
  const root = await getProjectRoot(sandbox);
  const current = publishedPaths(project, root).current;
  const exists = await sandbox.process.executeCommand(`test -f ${shellQuote(`${current}/package.json`)}`, root, undefined, 10);
  if (exists.exitCode !== 0) return null;
  let health = await getPreviewHealth(sandbox, PUBLISHED_PORT);
  if (!health.healthy) {
    const command = await publishedStartCommand(sandbox, current);
    await startPublishedProcess(sandbox, project, current, command);
    health = await getPreviewHealth(sandbox, PUBLISHED_PORT);
  }
  if (!health.healthy) return null;
  await configurePublishedLifecycle(sandbox);
  return sandbox;
}

async function resolvePublishedAppRuntimeUrl(project: Project) {
  const sandbox = await ensurePublishedRuntime(project);
  if (!sandbox) return null;
  // Serving the published copy must not change the project's status: that tracks the editor's live preview
  // and whether there are changes waiting to publish.
  return getVerifiedSignedPreviewUrl(sandbox, PUBLISHED_PORT);
}

/**
 * Where a custom preview proxy (cloudflare/edge-worker.js) forwards a published app's traffic:
 * Daytona's standard preview URL for the production port plus the sandbox's preview token.
 * See https://www.daytona.io/docs/en/custom-preview-proxy/
 */
export type PublishedProxyTarget = { upstream: string; token: string };

type CachedProxyTarget = PublishedProxyTarget & { issuedAt: number; checkedAt: number };

declare global {
  var __cognixPublishedProxyTargets: Map<string, CachedProxyTarget> | undefined;
  var __cognixPublishedProxyLookups: Map<string, Promise<PublishedProxyTarget | null>> | undefined;
  var __cognixPreviewProxyTargets: Map<string, CachedProxyTarget> | undefined;
  var __cognixPreviewProxyLookups: Map<string, Promise<PublishedProxyTarget | null>> | undefined;
}

const publishedProxyTargets =
  globalThis.__cognixPublishedProxyTargets ?? (globalThis.__cognixPublishedProxyTargets = new Map());
const publishedProxyLookups =
  globalThis.__cognixPublishedProxyLookups ?? (globalThis.__cognixPublishedProxyLookups = new Map());
const previewProxyTargets =
  globalThis.__cognixPreviewProxyTargets ?? (globalThis.__cognixPreviewProxyTargets = new Map());
const previewProxyLookups =
  globalThis.__cognixPreviewProxyLookups ?? (globalThis.__cognixPreviewProxyLookups = new Map());

function forgetPublishedProxyTarget(projectId: string) {
  publishedProxyTargets.delete(projectId);
  publishedProxyLookups.delete(projectId);
}

function forgetPreviewProxyTarget(projectId: string) {
  previewProxyTargets.delete(projectId);
  previewProxyLookups.delete(projectId);
}

function rememberPreviewProxyTarget(projectId: string, target: PublishedProxyTarget) {
  if (previewProxyTargets.size >= MAX_RUNTIME_CACHE_ENTRIES && !previewProxyTargets.has(projectId)) {
    const oldest = previewProxyTargets.keys().next().value;
    if (oldest) previewProxyTargets.delete(oldest);
  }
  const now = Date.now();
  previewProxyTargets.set(projectId, { ...target, issuedAt: now, checkedAt: now });
}

/** Headers a custom proxy sends to Daytona so the sandbox sees the visitor's host and no Daytona interstitial. */
export function publishedProxyHeaders(target: Pick<PublishedProxyTarget, "token">, forwardedHost: string) {
  return {
    "X-Daytona-Preview-Token": target.token,
    "X-Daytona-Skip-Preview-Warning": "true",
    // Daytona's default CORS policy allows every origin with credentials. The published app sets its own.
    "X-Daytona-Disable-CORS": "true",
    "X-Forwarded-Host": forwardedHost,
    "X-Forwarded-Proto": "https",
    "X-Daytona-Trust-Forwarded-Host": "true",
  };
}

async function isProxyTargetHealthy(target: PublishedProxyTarget, timeoutMs = 8_000) {
  try {
    const response = await fetch(target.upstream, {
      cache: "no-store",
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        "X-Daytona-Preview-Token": target.token,
        "X-Daytona-Skip-Preview-Warning": "true",
        "X-Daytona-Skip-Last-Activity-Update": "true",
      },
    });
    await response.body?.cancel();
    return isHealthyPreviewStatus(response.status);
  } catch {
    return false;
  }
}

async function verifyPortProxyTarget(sandbox: Sandbox, port: number): Promise<PublishedProxyTarget | null> {
  for (let attempt = 0; attempt < PREVIEW_PROXY_VERIFY_ATTEMPTS; attempt += 1) {
    const link = await sandbox.getPreviewLink(port);
    const target = { upstream: link.url, token: link.token };
    if (await isProxyTargetHealthy(target)) return target;
    if (attempt < PREVIEW_PROXY_VERIFY_ATTEMPTS - 1) {
      await new Promise((resolve) => setTimeout(resolve, 800 * (attempt + 1)));
    }
  }
  return null;
}

async function resolvePublishedProxyTarget(project: Project): Promise<PublishedProxyTarget | null> {
  const sandbox = await ensurePublishedRuntime(project);
  if (!sandbox) return null;
  return verifyPortProxyTarget(sandbox, PUBLISHED_PORT);
}

async function resolvePreviewProxyTarget(project: Project): Promise<PublishedProxyTarget | null> {
  const sandbox = await getSandbox(project);
  if (!sandbox) return null;
  if (!(await ensureDevServerHealthy(sandbox, project, 3000))) return null;
  return verifyPortProxyTarget(sandbox, 3000);
}

/**
 * Returns the verified Daytona upstream and preview token for a live dev preview (port 3000),
 * waking the sandbox and starting `npm run dev` when needed.
 */
export async function getPreviewProxyTarget(project: Project, options: { fresh?: boolean } = {}) {
  const cached = options.fresh ? undefined : previewProxyTargets.get(project.id);
  if (cached && Date.now() - cached.issuedAt < PUBLISHED_URL_REUSE_MS) {
    if (Date.now() - cached.checkedAt < PUBLISHED_URL_RECHECK_MS) return { upstream: cached.upstream, token: cached.token };
    if (await isProxyTargetHealthy(cached, 5_000)) {
      cached.checkedAt = Date.now();
      return { upstream: cached.upstream, token: cached.token };
    }
  }
  previewProxyTargets.delete(project.id);

  let lookup = previewProxyLookups.get(project.id);
  if (!lookup) {
    lookup = resolvePreviewProxyTarget(project)
      .then((target) => {
        if (target) rememberPreviewProxyTarget(project.id, target);
        return target;
      })
      .finally(() => previewProxyLookups.delete(project.id));
    previewProxyLookups.set(project.id, lookup);
  }
  return lookup;
}

/**
 * Returns the verified Daytona upstream and preview token for a published app, starting it when needed.
 * Like the runtime URL, a recent result is reused and concurrent lookups for one project share a request.
 * The token never leaves the server except to the Cognix edge worker, which authenticates with COGNIX_EDGE_SECRET.
 */
export async function getPublishedProxyTarget(project: Project, options: { fresh?: boolean } = {}) {
  const cached = options.fresh ? undefined : publishedProxyTargets.get(project.id);
  if (cached && Date.now() - cached.issuedAt < PUBLISHED_URL_REUSE_MS) {
    if (Date.now() - cached.checkedAt < PUBLISHED_URL_RECHECK_MS) return { upstream: cached.upstream, token: cached.token };
    if (await isProxyTargetHealthy(cached, 5_000)) {
      cached.checkedAt = Date.now();
      return { upstream: cached.upstream, token: cached.token };
    }
  }
  publishedProxyTargets.delete(project.id);

  let lookup = publishedProxyLookups.get(project.id);
  if (!lookup) {
    lookup = resolvePublishedProxyTarget(project)
      .then((target) => {
        if (target) {
          if (publishedProxyTargets.size >= MAX_RUNTIME_CACHE_ENTRIES && !publishedProxyTargets.has(project.id)) {
            const oldest = publishedProxyTargets.keys().next().value;
            if (oldest) publishedProxyTargets.delete(oldest);
          }
          const now = Date.now();
          publishedProxyTargets.set(project.id, { ...target, issuedAt: now, checkedAt: now });
        }
        return target;
      })
      .finally(() => publishedProxyLookups.delete(project.id));
    publishedProxyLookups.set(project.id, lookup);
  }
  return lookup;
}

export async function stopPublishedApp(project: Project) {
  publishedRuntimes.delete(project.id);
  forgetPublishedProxyTarget(project.id);
  const sandbox = await getSandbox(project);
  if (!sandbox) return;
  await stopPublishedSession(sandbox, project);
  await sandbox.setAutostopInterval(5);
  await sandbox.setAutoArchiveInterval(1440);
  await sandbox.setAutoDeleteInterval(-1);
}

/**
 * Packs a downloadable `.tar.gz` source archive of the project workspace while excluding
 * `node_modules`, `.next`, `.git`, logs, internal snapshots, and `.env*` files at every directory depth.
 */
export async function exportProjectArchive(project: Project): Promise<Buffer | null> {
  const sandbox = await getSandbox(project);
  if (!sandbox) return null;
  const root = await getProjectRoot(sandbox);
  const archiveName = `.cognix-export-${project.id.replace(/[^a-zA-Z0-9_-]/g, "")}.tar.gz`;
  const result = await sandbox.process.executeCommand(
    `tar --warning=no-file-changed --ignore-failed-read --exclude='./node_modules' --exclude='./.next' --exclude='./.git' --exclude='./.cognix-*' --exclude='.env*' --exclude='*.log' -czf ${shellQuote(archiveName)} .`,
    root,
    undefined,
    150,
  );
  if (result.exitCode !== 0 && result.exitCode !== 1) {
    throw new Error(`The project archive could not be created:\n${result.result.slice(-2000)}`);
  }
  const remotePath = `${getProjectFsRoot()}/${archiveName}`;
  try {
    return await sandbox.fs.downloadFile(remotePath);
  } finally {
    await sandbox.fs.deleteFile(remotePath).catch(() => undefined);
  }
}

/** Permanently deletes the project's sandbox, including its development preview and published runtime. */
export async function deleteProjectSandbox(project: Project) {
  publishedRuntimes.delete(project.id);
  publishedRuntimeLookups.delete(project.id);
  forgetPublishedProxyTarget(project.id);
  forgetPreviewProxyTarget(project.id);
  if (!project.sandboxId) return;
  try {
    const sandbox = await getClient().get(project.sandboxId);
    await sandbox.delete(60);
  } catch (error) {
    // A sandbox that is already gone needs no cleanup.
    if (error instanceof DaytonaNotFoundError) return;
    throw error;
  }
}

/**
 * Reads the project's source files from its sandbox for committing to GitHub.
 * Dependencies, build output, `.git`, logs, and every `.env*` file are excluded, the same as Download.
 * Credentials never enter the sandbox: this only packs files there and reads them on the server.
 */
export async function readProjectSnapshot(project: Project, limits = { maxFileBytes: 25 * 1024 * 1024, maxTotalBytes: 150 * 1024 * 1024 }) {
  const sandbox = await getSandbox(project);
  if (!sandbox) return null;
  const root = await getProjectRoot(sandbox);
  const archiveName = `.cognix-snapshot-${project.id}.tar.gz`;
  const result = await sandbox.process.executeCommand(
    `tar --warning=no-file-changed --ignore-failed-read --exclude='./node_modules' --exclude='./.next' --exclude='./.git' --exclude='./${archiveName}' --exclude='./.cognix-export-*' --exclude='.env*' --exclude='*.log' --exclude='./uploads' -czf '${archiveName}' .`,
    root,
    undefined,
    150,
  );
  // GNU tar exits 1 when a file changed while it was read (a running dev server does this). The archive is still valid.
  if (result.exitCode !== 0 && result.exitCode !== 1) throw new Error(`The project files could not be packed:\n${result.result.slice(-2000)}`);
  const remotePath = `${getProjectFsRoot()}/${archiveName}`;
  try {
    const archive = await sandbox.fs.downloadFile(remotePath);
    const { extractTarGz } = await import("./tar");
    return extractTarGz(archive, limits);
  } finally {
    await sandbox.fs.deleteFile(remotePath).catch(() => undefined);
  }
}

/** Paths Git sync never reads from or writes to the sandbox: dependencies, build output, secrets, logs. */
export function isSyncablePath(filePath: string) {
  const segments = filePath.split("/");
  if (!filePath || filePath.startsWith("/") || segments.some((segment) => segment === ".." || segment === "." || segment === "")) return false;
  const [first] = segments;
  if (["node_modules", ".next", ".git", "uploads"].includes(first)) return false;
  const name = segments.at(-1) ?? "";
  return !name.startsWith(".env") && !name.endsWith(".log") && !name.startsWith(".cognix-");
}

/**
 * Applies files pulled from GitHub to the sandbox. Every path is checked again here, so a crafted
 * repository can't write outside the project, replace `.env*`, or touch dependencies.
 */
export async function applyProjectFiles(
  project: Project,
  changes: { write: { path: string; content: Buffer }[]; remove: string[] },
) {
  const sandbox = await getSandbox(project);
  if (!sandbox) throw new Error("Build the project before syncing files into it.");
  const root = await getProjectRoot(sandbox);
  const fsRoot = getProjectFsRoot();
  const write = changes.write.filter((file) => isSyncablePath(file.path));
  const remove = changes.remove.filter((filePath) => isSyncablePath(filePath));

  const folders = [...new Set(write.map((file) => path.posix.dirname(file.path)).filter((folder) => folder !== "."))];
  for (let index = 0; index < folders.length; index += 200) {
    const batch = folders.slice(index, index + 200).map((folder) => shellQuote(folder)).join(" ");
    await sandbox.process.executeCommand(`mkdir -p -- ${batch}`, root, undefined, 30);
  }
  for (let index = 0; index < write.length; index += 50) {
    await sandbox.fs.uploadFiles(
      write.slice(index, index + 50).map((file) => ({ source: file.content, destination: `${fsRoot}/${file.path}` })),
      120,
    );
  }
  for (let index = 0; index < remove.length; index += 200) {
    const batch = remove.slice(index, index + 200).map((file) => shellQuote(file)).join(" ");
    await sandbox.process.executeCommand(`rm -f -- ${batch}`, root, undefined, 30);
  }

  // New or changed dependencies need installing before the dev server can use them. Runs in the background.
  if (write.some((file) => /^(package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)$/.test(file.path))) {
    const sessionId = `cognix-sync-${project.id.slice(0, 12)}`;
    await sandbox.process.createSession(sessionId).catch(() => undefined);
    await sandbox.process
      .executeSessionCommand(sessionId, { command: `cd ${shellQuote(root)} && npm install --include=dev --no-audit --no-fund`, runAsync: true }, 30)
      .catch(() => undefined);
  }
  return { written: write.length, removed: remove.length };
}

/**
 * Copies a project's source files into another project's new sandbox, then installs dependencies and
 * starts the preview. Secrets (`.env*`), dependencies, build output, and Git data are not copied.
 */
export async function copyProjectSandbox(source: Project, target: Project) {
  const snapshot = await readProjectSnapshot(source);
  if (!snapshot) throw new Error("The original project has no files to copy yet.");
  const { sandbox, project } = await ensureSandbox(target);
  const root = await getProjectRoot(sandbox);
  await sandbox.process.executeCommand("mkdir -p app", path.posix.dirname(root), undefined, 30);
  await applyProjectFiles(project, { write: snapshot.files.map((file) => ({ path: file.path, content: file.content })), remove: [] });
  const install = await sandbox.process.executeCommand("npm install --include=dev --no-audit --no-fund", root, { CI: "1" }, 600);
  if (install.exitCode !== 0) throw new Error(`Dependencies couldn't be installed:\n${install.result.slice(-3000)}`);
  await resumeDevelopmentPreview(sandbox, project, root);
  return { project, files: snapshot.files };
}

export async function stopDevelopmentPreview(sandbox: Sandbox, project: Project, root: string) {
  await pauseDevelopmentPreview(sandbox, project, root);
  forgetPreviewProxyTarget(project.id);
}

export async function restartDevelopmentPreview(sandbox: Sandbox, project: Project, root: string) {
  await pauseDevelopmentPreview(sandbox, project, root);
  forgetPreviewProxyTarget(project.id);
  await resumeDevelopmentPreview(sandbox, project, root);
}

const previewRebuilds = new Map<string, Promise<void>>();

/** Serialize visual edits so a slower build cannot replace a more recent revision. */
export async function rebuildAndRestartPreview(project: Project) {
  const prior = previewRebuilds.get(project.id);
  const job = (prior ?? Promise.resolve()).catch(() => undefined).then(() => rebuildVisualPreview(project));
  previewRebuilds.set(project.id, job);
  try {
    await job;
  } finally {
    if (previewRebuilds.get(project.id) === job) previewRebuilds.delete(project.id);
  }
}

async function rebuildVisualPreview(project: Project) {
  if (!project.sandboxId || !isDaytonaConfigured) return;
  const sandbox = await getSandbox(project);
  if (!sandbox) return;
  const root = await getProjectRoot(sandbox);
  const hasNextBuild = await sandbox.process.executeCommand("test -f .next/BUILD_ID", root, undefined, 10);
  if (hasNextBuild.exitCode !== 0) return;

  const stage = path.posix.join(path.posix.dirname(root), ".cognix-preview-" + crypto.randomUUID());
  const limits = path.posix.join(stage, ".cognix-build-limits.cjs");
  const previous = stage + ".previous";
  try {
    const prepared = await sandbox.process.executeCommand([
      `mkdir -m 700 -- ${shellQuote(stage)}`,
      `tar --exclude='./node_modules' --exclude='./.next' --exclude='./.git' --exclude='./.cognix-*' -cf - . | tar -xf - -C ${shellQuote(stage)}`,
      clonePublishedDependenciesCommand(path.posix.join(root, "node_modules"), path.posix.join(stage, "node_modules")),
    ].join(" && "), root, undefined, 120);
    if (prepared.exitCode !== 0) throw new Error("Preview staging failed. Check disk space and retry.");
    await sandbox.fs.uploadFile(Buffer.from(publishedBuildLimitsSource), path.posix.relative(path.posix.dirname(root), limits));
    const build = await sandbox.process.executeCommand("npm run build && test -s .next/BUILD_ID", stage, {
      CI: "1", COGNIX_HOSTED_PREVIEW: "1", NEXT_TELEMETRY_DISABLED: "1",
      NODE_OPTIONS: `--max-old-space-size=680 --require=${limits}`,
    }, 240);
    if (build.exitCode !== 0) throw new Error("Preview build failed. The previous version is still running.");
    await activateCandidate({
      sandbox, root, current: path.posix.join(root, ".next"), candidate: path.posix.join(stage, ".next"),
      previous, hadCurrent: true,
      stop: () => stopDevelopmentPreview(sandbox, project, root),
      start: () => resumeDevelopmentPreview(sandbox, project, root),
    });
    await sandbox.process.executeCommand(`rm -rf -- ${shellQuote(previous)}`, root, undefined, 60).catch(() => undefined);
  } finally {
    await sandbox.process.executeCommand(`rm -rf -- ${shellQuote(stage)}`, root, undefined, 60).catch(() => undefined);
  }
}

export async function syncProjectEnv(project: Project, options: { strict?: boolean } = {}) {
  const sandbox = await getSandbox(project);
  if (!sandbox) {
    if (options.strict) throw new Error("Workspace unavailable. Reconnect the preview and retry.");
    return;
  }

  const root = await getProjectRoot(sandbox);
  await writeProjectEnvFiles(sandbox, project, root);

  if (project.mode === "security") return;

  // Restart any active development session (`cognix-*` or `cognix-preview-*`) so Next.js reloads `.env.local` immediately.
  let hasActiveCommand = false;
  for (const sessionId of developmentSessionIds(project)) {
    try {
      const session = await sandbox.process.getSession(sessionId);
      if (session.commands?.some((command) => command.exitCode == null)) {
        hasActiveCommand = true;
        break;
      }
    } catch {
      // Session doesn't exist
    }
  }

  const health = await getPreviewHealth(sandbox, 3000);
  if (hasActiveCommand || health.reachable) {
    if (project.status === "error" && (await sandbox.process.executeCommand("test -f ../.curator-recovered", root, undefined, 5)).exitCode === 0) {
      await recoverVerifiedPreview(sandbox, project, root);
      return;
    }
    await restartDevelopmentPreview(sandbox, project, root).catch((error) => {
      if (options.strict) throw error;
    });
  }
}

/**
 * Reads the running sandbox's persistent dev-server output (`npm run dev` stdout/stderr)
 * plus active background session logs, scrubbing all decrypted project secrets.
 */
export async function readSandboxRuntimeLogs(
  project: Project,
  options?: { maxLines?: number; skipWake?: boolean },
): Promise<{
  serverLogs: string;
  previewHealthy: boolean;
  previewStatus: string;
  sandboxRunning: boolean;
}> {
  if (!project.sandboxId || !isDaytonaConfigured) {
    return { serverLogs: "", previewHealthy: false, previewStatus: "000", sandboxRunning: false };
  }

  let sandbox: Sandbox;
  try {
    sandbox = await getClient().get(project.sandboxId);
  } catch {
    return { serverLogs: "", previewHealthy: false, previewStatus: "000", sandboxRunning: false };
  }

  if (String(sandbox.state) !== "started") {
    if (options?.skipWake) {
      return { serverLogs: "", previewHealthy: false, previewStatus: "stopped", sandboxRunning: false };
    }
    await wakeSandbox(sandbox);
  }

  const maxLines = Math.max(20, Math.min(400, Math.trunc(options?.maxLines ?? 160)));
  const root = await getProjectRoot(sandbox);
  const logFile = devServerLogPath(root);

  const { getDecryptedSecrets } = await import("./store");
  const [secrets, health, logRead] = await Promise.all([
    getDecryptedSecrets(project.id).catch(() => ({} as Record<string, string>)),
    getPreviewHealth(sandbox, 3000).catch(() => ({ healthy: false, reachable: false, status: "000" })),
    sandbox.process
      .executeCommand(`if [ -f ${shellQuote(logFile)} ]; then tail -n ${maxLines} ${shellQuote(logFile)}; fi`, root, undefined, 10)
      .catch(() => ({ exitCode: 0, result: "" })),
  ]);

  const fileLogs = logRead.result?.trim() ?? "";

  // Also inspect active Daytona process sessions (`cognix-*` and `cognix-preview-*`) so processes started
  // directly by the agent or before `.cognix-dev-server.log` existed always appear in the Sandbox Console.
  const sessionChunks: string[] = [];
  try {
    const sessions = await sandbox.process.listSessions();
    for (const session of sessions) {
      if (session.sessionId === publishedSessionId(project)) continue;
      const fullSession = await sandbox.process.getSession(session.sessionId).catch(() => session);
      const recentCommands = (fullSession.commands ?? []).slice(-3);
      for (const cmd of recentCommands) {
        const logs = await sandbox.process.getSessionCommandLogs(session.sessionId, cmd.id).catch(() => null);
        const text = [logs?.stdout, logs?.stderr, logs?.output].filter(Boolean).join("\n").trim();
        if (text && (!fileLogs || !fileLogs.includes(text.slice(-160)))) {
          sessionChunks.push(text);
        }
      }
    }
  } catch {
    // Fallback to fileLogs when session listing is unavailable
  }

  const combinedLogs = [fileLogs, ...sessionChunks]
    .filter(Boolean)
    .join("\n")
    .split("\n")
    .slice(-maxLines)
    .join("\n");

  const secretValues = Object.values(secrets);
  return {
    serverLogs: redactConsoleSecrets(combinedLogs, secretValues).slice(-24_000),
    previewHealthy: health.healthy,
    previewStatus: health.status,
    sandboxRunning: true,
  };
}

/** Clears the persistent `.cognix-dev-server.log` file inside a running sandbox. */
export async function clearSandboxRuntimeLogs(project: Project): Promise<void> {
  if (!project.sandboxId || !isDaytonaConfigured) return;
  try {
    const sandbox = await getClient().get(project.sandboxId);
    if (String(sandbox.state) !== "started") return;
    const root = await getProjectRoot(sandbox);
    const logFile = devServerLogPath(root);
    await sandbox.process.executeCommand(`: > ${shellQuote(logFile)}`, root, undefined, 10).catch(() => undefined);
  } catch {
    // Ignore when sandbox is offline
  }
}

// Keep every Daytona lifecycle operation behind this module.

// REA-Web lives alongside the app, never inside its Git tree or public directory.
export async function stageCloneTools(
  sandbox: Sandbox, root: string, directory: string, files: Record<string, Buffer>, url: URL, address: string,
) {
  const cwd = path.posix.join(path.posix.dirname(root), directory);
  const entries = await readdir(vendorRoot, { recursive: true, withFileTypes: true });
  const pack = await Promise.all(entries.filter(e => e.isFile()).map(async e => {
    const file = path.join(e.parentPath, e.name);
    return [path.relative(vendorRoot, file).split(path.sep).join("/"), await readFile(/* turbopackIgnore: true */ file, "utf8")];
  }));
  const unpack = 'const fs=require("fs"); for(const [file,data] of JSON.parse(require("zlib").gunzipSync(fs.readFileSync("tools.gz")).toString())) {fs.mkdirSync(require("path").dirname(file),{recursive:true});fs.writeFileSync(file,data)}';
  const init = await sandbox.process.executeCommand("mkdir -m 700 " + shellQuote(directory) +
    " && mkdir -p " + shellQuote(directory + "/.rea/reference"), path.posix.dirname(root), undefined, 10);
  if (init.exitCode) throw new Error("Could not prepare the clone workspace. Retry the build.");
  await sandbox.fs.uploadFiles([
    { destination: directory + "/tools.gz", source: gzipSync(JSON.stringify(pack)) },
    ...Object.entries(files).map(([name, source]) => ({ destination: directory + "/.rea/reference/" + name, source })),
  ]);
  const setup = await sandbox.process.executeCommand([
    "node -e " + shellQuote(unpack),
    "npm ci --prefix " + scriptDir + " --ignore-scripts --no-audit --no-fund",
    ...["desktop", "mobile"].map(view => "node " + scriptDir + "/slice.mjs .rea/reference/" + view + ".png"),
  ].join(" && "), cwd, undefined, 90);
  if (setup.exitCode) throw new Error("REA-Web tool setup failed. Check sandbox storage and npm access and retry.");
  const probes = await probeViews(sandbox, cwd, directory, { url, address });
  if (!probes.some(p => p.samples)) return null;
  return Promise.all(probes.map(async ({ view, samples, limits }) => ({
    view, limits, samples: samples ? evidenceBudget(samples, view === "desktop" ? 5200 : 3200) : "unavailable",
    sheet: samples?.some(s => s.kind === "surface")
      ? await cloneImage(sandbox, directory + "/.rea/motion/reference" + (view === "mobile" ? "-mobile" : "") + "/surface-motion.png", 1_500_000)
      : null,
  })));
}

export async function cleanCloneWorkspace(sandbox: Sandbox, root: string, directory: string) {
  if (!/^\.curator-rea-[a-f0-9]{20}$/.test(directory)) return;
  await sandbox.process.executeCommand("rm -rf -- " + shellQuote(directory), path.posix.dirname(root), undefined, 15);
}

const browserEnv = 'export REA_BROWSER="$(find /opt/curator-browser -type f -name chrome-headless-shell -print -quit 2>/dev/null)"; ';

async function readMotion(sandbox: Sandbox, file: string) {
  try {
    if ((await sandbox.fs.getFileDetails(file)).size > 2_000_000) return null;
    const data = await sandbox.fs.downloadFile(file);
    if (data.length > 2_000_000) return null;
    const report = JSON.parse(data.toString());
    return { samples: motionSamples(report), limits: coverageLimits(report) };
  } catch { return null; }
}

async function probeViews(sandbox: Sandbox, cwd: string, directory: string, source?: { url: URL; address: string }) {
  return Promise.all((["desktop", "mobile"] as const).map(async view => {
    const suffix = view === "mobile" ? "-mobile" : "";
    const out = ".rea/motion/" + (source ? "reference" : "build") + suffix;
    const reference = ".rea/motion/reference" + suffix + "/report.json";
    const command = browserEnv + "timeout 60s node " + scriptDir + "/probe.mjs " +
      (source ? shellQuote(source.url.href) : "http://127.0.0.1:3000") +
      " --viewport " + (suffix ? "390x844" : "1440x900") + " --max-hover 10 --out " + out +
      (source ? "" : " --against " + reference);
    const result = await sandbox.process.executeCommand(command, cwd, source ? {
      REA_PIN: "MAP " + source.url.hostname + " " + source.address + ", MAP * ~NOTFOUND",
    } : undefined, 65).catch(() => null);
    const report = result?.exitCode === 0 ? await readMotion(sandbox, directory + "/" + out + "/report.json") : null;
    const samples = report?.samples ?? null;
    const baseline = !source && samples ? await readMotion(sandbox, directory + "/" + reference) : null;
    const differences = baseline?.samples && samples ? behaviorDiff(baseline.samples, samples) : null;
    const limits = [...new Set([...(baseline?.limits ?? []), ...(report?.limits ?? [])])];
    const counts = !source && result?.exitCode === 0 ? motionComparison(result.result) : null;
    return { view, samples, differences, counts, limits };
  }));
}

export async function compareClone(sandbox: Sandbox, root: string, directory: string) {
  const cwd = path.posix.join(path.posix.dirname(root), directory);
  const cmd = [
    "node " + scriptDir + "/snapshot.mjs http://127.0.0.1:3000",
    ...["desktop", "mobile"].map(view => "node " + scriptDir + "/compare.mjs .rea/reference/" + view +
      ".png .rea/build/" + view + ".png --out .rea/compare/" + view),
  ].join(" && ");
  const result = await sandbox.process.executeCommand(browserEnv + cmd, cwd, undefined, 80);
  if (result.exitCode) return null;
  const scores = [...result.result.matchAll(/Overall mismatch: ([\d.e+-]+)%/g)].map(m => Number(m[1]));
  if (scores.length !== 2 || scores.some(n => !(n >= 0 && n <= 100))) return null;
  const probes = await probeViews(sandbox, cwd, directory);
  const unverified = probes.flatMap(p => !p.differences ? [p.view] :
    p.limits.length ? [p.view + " (" + p.limits.join(", ") + ")"] : []);
  const gaps = probes.every(p => !p.differences && !p.counts) ? null : probes.flatMap(p => [
    ...[...new Set(p.differences?.map(d => d.kind))].map(kind => kind + " differs (" + p.view + ")"),
    ...(p.counts ?? []).map(count => count + " (" + p.view + ")"),
  ]);
  const behavior = probes.map(p => ({ view: p.view, differences: p.differences && evidenceBudget(p.differences, 3000) }));
  const layout = await Promise.all(["desktop", "mobile"].map(async view => {
    const file = directory + "/.rea/compare/" + view + "/report.json";
    try {
      if ((await sandbox.fs.getFileDetails(file)).size > 256_000) return null;
      const { heightDeltaPx, firstDivergingTile, worstTiles, strictMismatchPercent, colorShifts } =
        JSON.parse((await sandbox.fs.downloadFile(file)).toString());
      if (!Number.isSafeInteger(heightDeltaPx)) return null;
      const tiles = [...new Set<number>([firstDivergingTile, worstTiles?.[0]])]
        .filter(tile => Number.isSafeInteger(tile) && tile > 0 && tile <= 100);
      const strict = Number.isFinite(strictMismatchPercent) && strictMismatchPercent >= 0 && strictMismatchPercent <= 100
        ? Number(strictMismatchPercent) : null;
      const shifts = Array.isArray(colorShifts) ? colorShifts.slice(0, 4).flatMap(item =>
        typeof item?.expected === "string" && /^[a-f0-9]{8}$/.test(item.expected) &&
        typeof item.actual === "string" && /^[a-f0-9]{8}$/.test(item.actual) &&
        Number.isSafeInteger(item.x) && Number.isSafeInteger(item.y)
          ? [{ x: item.x, y: item.y, expected: item.expected, actual: item.actual }] : []) : [];
      return { view, heightDeltaPx, tiles, strict, shifts };
    } catch { return null; }
  }));
  const behaviorErrors = unverified.length ? undefined : probes.reduce((sum, p) => sum + (p.differences?.length ?? 0), 0);
  return { scores, gaps, layout, behavior, unverified, behaviorErrors };
}

async function cloneImage(sandbox: Sandbox, file: string, limit: number) {
  const info = await sandbox.fs.getFileDetails(file).catch(() => null);
  if (!info || info.size > limit) return null;
  const data = await sandbox.fs.downloadFile(file).catch(() => null);
  return data && data.length <= limit && data.subarray(0, 8).toString("hex") === "89504e470d0a1a0a" ? data : null;
}

export async function cloneComparisonImages(sandbox: Sandbox, directory: string,
  { layout, gaps }: NonNullable<Awaited<ReturnType<typeof compareClone>>>) {
  const images: { label: string; data: Buffer }[] = [];
  let remaining = 6_000_000;
  async function add(file: string, label: string) {
    const data = await cloneImage(sandbox, file, Math.min(remaining, 4_000_000));
    if (!data) return;
    remaining -= data.length;
    images.push({ label, data });
  }
  for (const item of layout) {
    if (!item) continue;
    const { view, tiles } = item;
    const prefix = directory + "/.rea/compare/" + view;
    for (const tile of tiles) {
      const file = prefix + "/tile-" + String(tile).padStart(2, "0") + ".png";
      await add(file, view + " tile " + tile + ". Reference left, implementation right.");
    }
  }
  const sheet = motionSheet(gaps);
  if (sheet) {
    for (const side of ["reference", "build"]) {
      const suffix = gaps?.[0]?.endsWith("(mobile)") ? "-mobile" : "";
      await add(directory + "/.rea/motion/" + side + suffix + "/" + sheet + ".png", side + suffix + " interaction sheet " + sheet);
    }
  }
  return images;
}
