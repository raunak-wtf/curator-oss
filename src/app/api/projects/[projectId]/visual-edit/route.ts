import { requireViewer } from "@/lib/auth0";
import { ensurePreviewUrl, getProjectFsRoot, getProjectRoot, getSandbox } from "@/lib/daytona";
import { parseAppsHostname } from "@/lib/domains";
import { errorResponse, notFound } from "@/lib/http";
import { buildOwnerPreviewFrameUrl, signPreviewGrant } from "@/lib/preview-access";
import { getProject } from "@/lib/store";
import { ensureVisualEditBridge } from "@/lib/visual-edit-bridge";

type Context = { params: Promise<{ projectId: string }> };

export const runtime = "nodejs";
export const maxDuration = 120;

export async function POST(_request: Request, context: Context) {
  try {
    const viewer = await requireViewer();
    const { projectId } = await context.params;
    const project = await getProject(projectId, viewer.id);
    if (!project) return notFound();

    const sandbox = await getSandbox(project);
    if (!sandbox) {
      return Response.json({ error: "Build the app before selecting preview elements." }, { status: 409 });
    }

    const root = await getProjectRoot(sandbox);
    const result = await ensureVisualEditBridge(sandbox, root, getProjectFsRoot());
    if (!result.installed) {
      return Response.json(
        { error: "Cognix could not find a Next.js root layout to enable visual selection." },
        { status: 409 },
      );
    }

    const url = await ensurePreviewUrl(project);
    if (!url) {
      return Response.json({ error: "Start or repair the preview before selecting elements." }, { status: 409 });
    }
    let frameUrl = url;
    try {
      const host = new URL(url).hostname;
      if (parseAppsHostname(host)?.kind === "preview" && (process.env.COGNIX_EDGE_SECRET || process.env.AUTH0_SECRET)) {
        const grant = signPreviewGrant({
          pid: project.id,
          host,
          role: "owner",
          ver: project.previewAccessVersion ?? 1,
          email: viewer.email,
          ttlSeconds: 12 * 3600,
        });
        frameUrl = buildOwnerPreviewFrameUrl(url, grant, "/");
      }
    } catch {
      frameUrl = url;
    }
    return Response.json({ url, frameUrl, changed: result.changed });
  } catch (error) {
    return errorResponse(error);
  }
}
