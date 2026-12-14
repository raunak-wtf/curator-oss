import { checkCloudServices } from "@/lib/cloud/health";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { requireViewer } from "@/lib/auth0";
import { ensureProjectStorageBucket, isBucketlineConfigured } from "@/lib/cloud/bucketline";
import { ensureProjectNeonDatabase, isNeonApiConfigured } from "@/lib/cloud/neon";
import { syncProjectEnv } from "@/lib/daytona";
import { errorResponse, notFound } from "@/lib/http";
import { isSecretsEncryptionConfigured } from "@/lib/secrets-crypto";
import { getDecryptedSecrets, getProject, getProjectCloud, listSecretNames, updateProjectCloud, upsertSecret } from "@/lib/store";

type Context = { params: Promise<{ projectId: string }> };

export const runtime = "nodejs";
export const maxDuration = 60;

const noStore = { "Cache-Control": "no-store" };

export async function GET(_request: Request, context: Context) {
  try {
    const viewer = await requireViewer();
    const { projectId } = await context.params;
    const project = await getProject(projectId, viewer.id);
    if (!project) return notFound();
    if (new URL(_request.url).searchParams.get("check") === "services") {
      const cloud = await getProjectCloud(project.id);
      if (cloud?.status !== "ready") return Response.json({ error: "Enable Cloud before checking services." }, { status: 409, headers: noStore });
      const services = await checkCloudServices(project.id, await getDecryptedSecrets(project.id));
      return Response.json({ services, checkedAt: new Date().toISOString() }, { headers: noStore });
    }
    const [cloud, secrets] = await Promise.all([
      getProjectCloud(project.id),
      listSecretNames(project.id),
    ]);
    const secretNames = secrets.map((s) => s.name);
    return Response.json(
      {
        status: cloud?.status ?? "disabled",
        enabled: cloud?.status === "ready",
        enabledAt: cloud?.status === "ready" ? cloud.updatedAt : null,
        neonApiConfigured: isNeonApiConfigured(),
        storageApiConfigured: isBucketlineConfigured(),
        neonProjectId: cloud?.neonProjectId ?? null,
        neonRegion: cloud?.neonRegion ?? null,
        lastError: cloud?.lastError ?? null,
        secretNames,
      },
      { headers: noStore },
    );
  } catch (error) {
    return errorResponse(error);
  }
}

export async function PUT(request: Request, context: Context) {
  try {
    const viewer = await requireViewer();
    const { projectId } = await context.params;
    const project = await getProject(projectId, viewer.id);
    if (!project) return notFound();
    const { enabled, features } = z.object({
      enabled: z.boolean(),
      features: z.array(z.enum(["database", "storage", "auth", "email"])).default([]),
    }).parse(await request.json());
    const needsAuth = features.includes("auth");
    const needsDatabase = needsAuth || features.includes("database");
    const needsStorage = features.includes("storage");

    const previous = await getProjectCloud(project.id);
    const setup = enabled && (needsDatabase || needsStorage);
    const provisioned: string[] = [];
    let warning: string | null = null;
    if (setup) {
      if (previous?.status !== "ready") {
        await updateProjectCloud(project.id, { status: "provisioning", lastError: null });
      }
      let step = "encrypted project secrets";
      try {
        if (!isSecretsEncryptionConfigured) throw new Error();
        const names = new Set((await listSecretNames(project.id)).map(secret => secret.name));
        if (needsDatabase) {
          step = "Cloud Database";
          if (isNeonApiConfigured()) {
            const result = await ensureProjectNeonDatabase(project);
            if (result.created) provisioned.push("DATABASE_URL", "DIRECT_URL");
          } else if (!names.has("DATABASE_URL")) throw new Error();
        }
        if (needsAuth && !names.has("BETTER_AUTH_SECRET")) {
          step = "the authentication secret";
          await upsertSecret(project.id, "BETTER_AUTH_SECRET", randomBytes(32).toString("base64url"), "cloud");
          provisioned.push("BETTER_AUTH_SECRET");
        }
        if (needsStorage) {
          step = "Cloud Storage";
          if (isBucketlineConfigured()) {
            const result = await ensureProjectStorageBucket(project);
            if (result.created) provisioned.push("S3_ENDPOINT", "S3_REGION", "S3_BUCKET", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY", "S3_CDN_URL");
          } else if (!["S3_ENDPOINT", "S3_BUCKET", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY"].every(name => names.has(name))) {
            throw new Error();
          }
        }
        if (project.sandboxId) {
          step = "the workspace environment";
          await syncProjectEnv(project, { strict: true });
        }
      } catch {
        warning = "Could not configure " + step + ". Check the service settings and retry Cloud setup.";
      }
    }
    const cloud = await updateProjectCloud(project.id, warning ? {
      status: previous?.status === "ready" ? "ready" : "error",
      lastError: warning,
    } : {
      status: enabled ? "ready" : "disabled",
      ...(needsStorage || !enabled ? { storageEnabled: enabled } : {}),
      ...(needsAuth || !enabled ? { authEnabled: enabled } : {}),
      lastError: null,
    });

    return Response.json(
      {
        status: cloud.status,
        setupSucceeded: !warning,
        enabled: cloud.status === "ready",
        enabledAt: cloud.status === "ready" ? cloud.updatedAt : null,
        neonApiConfigured: isNeonApiConfigured(),
        storageApiConfigured: isBucketlineConfigured(),
        neonProjectId: cloud.neonProjectId,
        neonRegion: cloud.neonRegion,
        provisioned,
        warning,
      },
      { headers: noStore },
    );
  } catch (error) {
    return errorResponse(error);
  }
}
