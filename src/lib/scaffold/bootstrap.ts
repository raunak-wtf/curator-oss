import path from "node:path";
import {
  buildDevServerCommand,
  getPreviewHealth,
  getPreviewUrl,
  writeProjectEnvFiles,
  type Sandbox,
} from "../daytona";
import { starterImageDirectory } from "./starter-image";
import { upsertProjectFile } from "../store";
import type { Project } from "../types";
import { composeScaffold, isEligibleForNewProjectScaffold } from "./composer";
import type { ScaffoldManifest } from "./types";

function shellQuote(value: string) {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

export type ScaffoldBootstrapResult =
  | { applied: false; reason: "existing_project" | "failed" }
  | {
      applied: true;
      manifest: ScaffoldManifest;
      changedPaths: string[];
      previewUrl: string | null;
      installDurationMs: number;
      previewStartDurationMs: number;
    };

/** Seed an empty workspace from the versioned image and start its development preview. */
export async function materializeProjectScaffold(input: {
  project: Project;
  sandbox: Sandbox;
  projectRoot: string;
  projectFsRoot: string;
  onStatus?: (label: string) => void | Promise<void>;
}): Promise<ScaffoldBootstrapResult> {
  const { project, sandbox, projectRoot, projectFsRoot, onStatus } = input;

  const existingListing = await sandbox.process
    .executeCommand("find . -maxdepth 2 -not -path './node_modules/*' -not -path './.next/*' -print", projectRoot, undefined, 15)
    .catch(() => ({ exitCode: 1, result: "" }));
  if (existingListing.exitCode !== 0) return { applied: false, reason: "failed" };
  const existingFiles = existingListing.result
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && line !== ".");

  if (!isEligibleForNewProjectScaffold(existingFiles)) {
    return { applied: false, reason: "existing_project" };
  }

  const composed = composeScaffold();
  await onStatus?.("Preparing blank Next.js App Router project");
  const installStart = Date.now();
  const imageRoot = starterImageDirectory(composed.manifest.contentHash);
  const warm = await sandbox.process.executeCommand(
    `test -x ${imageRoot}/node_modules/.bin/next`, projectRoot, undefined, 10,
  );
  if (warm.exitCode === 0) {
    const copy = await sandbox.process.executeCommand(
      `cp -R --reflink=auto -- ${imageRoot}/. .`, projectRoot, undefined, 90,
    );
    if (copy.exitCode !== 0) throw new Error("Could not copy the prepared Next.js starter.");
  } else {
    // Older sandboxes (including projects first opened in Plan mode) have no baked dependencies.
    const directories = [...new Set(composed.files.map((file) => path.posix.dirname(file.path)))];
    await sandbox.process.executeCommand(
      `mkdir -p -- ${directories.map(shellQuote).join(" ")}`, projectRoot, undefined, 20,
    );
    await sandbox.fs.uploadFiles(composed.files.map((file) => ({
      source: Buffer.from(file.content),
      destination: `${projectFsRoot}/${file.path}`,
    })));
    await onStatus?.("Installing locked starter dependencies");
    const install = await sandbox.process.executeCommand(
      "npm ci --include=dev --no-audit --no-fund", projectRoot, { CI: "1" }, 360,
    );
    if (install.exitCode !== 0) return { applied: false, reason: "failed" };
  }
  const installDurationMs = Date.now() - installStart;
  await Promise.all(composed.files.map((file) =>
    upsertProjectFile(project.id, file.path, file.content).catch(() => undefined),
  ));

  await writeProjectEnvFiles(sandbox, project, projectRoot);
  const previewStart = Date.now();
  await onStatus?.("Starting early live preview");
  const sessionId = `cognix-preview-${project.id.slice(0, 12)}`;
  try {
    await sandbox.process.getSession(sessionId);
  } catch {
    await sandbox.process.createSession(sessionId);
  }
  await sandbox.process.executeSessionCommand(
    sessionId,
    {
      command: buildDevServerCommand(projectRoot, 3000),
      runAsync: true,
      suppressInputEcho: true,
    },
    30,
  );

  await sandbox.process
    .executeCommand(
      "for i in $(seq 1 35); do status=$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 http://127.0.0.1:3000/api/health || true); case \"$status\" in 2*|3*) exit 0 ;; esac; sleep 1; done; exit 1",
      projectRoot,
      undefined,
      45,
    )
    .catch(() => ({ exitCode: 1, result: "" }));

  const health = await getPreviewHealth(sandbox, 3000).catch(() => ({ healthy: false, reachable: false, status: "000" }));
  const previewUrl = health.healthy ? await getPreviewUrl({ ...project, sandboxId: sandbox.id }, 3000).catch(() => null) : null;
  const previewStartDurationMs = Date.now() - previewStart;

  return {
    applied: true,
    manifest: composed.manifest,
    changedPaths: composed.files.map((file) => file.path),
    previewUrl,
    installDurationMs,
    previewStartDurationMs,
  };
}
