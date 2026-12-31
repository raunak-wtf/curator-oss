import { beforeEach, describe, expect, it, vi } from "vitest";
import { deployPublishedApp } from "@/lib/daytona";
import { getDecryptedSecrets, getProject, listProjectFiles, listSecretNames, updateProject } from "@/lib/store";
import { startPublishProjectWorkflow } from "@/lib/temporal/client";
import { isTemporalEnabled } from "@/lib/temporal/config";
import type { Project, ProjectFile, ProjectSecret } from "@/lib/types";
import { GET } from "../publish-check/route";
import { POST } from "./route";

vi.mock("@/lib/auth0", () => ({ requireViewer: async () => ({ id: "owner" }) }));
vi.mock("@/lib/daytona", () => ({ deployPublishedApp: vi.fn(), stopPublishedApp: vi.fn() }));
vi.mock("@/lib/dns", () => ({ verifyProjectDomains: vi.fn() }));
vi.mock("@/lib/temporal/client", () => ({
  startPublishProjectWorkflow: vi.fn(async () => ({ workflowId: "publish", runId: "run" })),
  cancelPublishProjectWorkflow: vi.fn(),
}));
vi.mock("@/lib/temporal/config", () => ({ isTemporalEnabled: vi.fn(() => true) }));
vi.mock("@/lib/store", () => ({
  getProject: vi.fn(),
  getProjectByPublishSlug: async () => null,
  listProjectDomains: async () => [],
  listProjectFiles: vi.fn(),
  listSecretNames: vi.fn(async () => []),
  getDecryptedSecrets: vi.fn(async () => ({})),
  updateProject: vi.fn(async (_id: string, _owner: string, patch: object) => patch),
  createMessage: vi.fn(),
}));

const project = { id: "p", ownerId: "owner", sandboxId: "box", status: "ready" } as Project;
const context = { params: Promise.resolve({ projectId: "p" }) };
const page = (content: string) => ({ path: "app/page.tsx", content }) as ProjectFile;
const publish = () => POST(new Request("https://example.test/publish", {
  method: "POST", body: JSON.stringify({ slug: "studio-app", readyToPublish: true }),
}), context);
const report = () => GET(new Request("https://example.test/check"), context);

describe("pre-publish checks", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(getProject).mockResolvedValue(project);
    vi.mocked(listProjectFiles).mockResolvedValue([page("export default () => <main>Hello</main>")]);
  });

  it.each([true, false])("rechecks after a clean report before queueing (Temporal %s)", async temporal => {
    vi.mocked(isTemporalEnabled).mockReturnValue(temporal);
    expect(await (await report()).json()).toMatchObject({ readyToPublish: true });
    const value = "private-example-token";
    vi.mocked(getDecryptedSecrets).mockResolvedValue({ CUSTOM_TOKEN: value });
    vi.mocked(listProjectFiles).mockResolvedValue([page(`export const token = "${value}";`)]);
    const response = await publish();
    expect(response.status).toBe(409);
    const message = await response.text();
    expect(message).toContain("critical");
    expect(message).not.toContain(value);
    expect(updateProject).not.toHaveBeenCalled();
    expect(startPublishProjectWorkflow).not.toHaveBeenCalled();
    expect(deployPublishedApp).not.toHaveBeenCalled();
  });

  it("keeps metadata warnings advisory and ignores non-secret Cloud settings", async () => {
    vi.mocked(getDecryptedSecrets).mockResolvedValue({ S3_REGION: "us-west-2", NEXT_PUBLIC_TITLE: "My studio" });
    vi.mocked(listProjectFiles).mockResolvedValue([page("export default () => <main>My studio us-west-2</main>")]);
    const check = await (await report()).json();
    expect(check.seoIssues.length).toBeGreaterThan(0);
    expect(check.securityIssues).toHaveLength(0);
    expect((await publish()).status).toBe(202);
    expect(startPublishProjectWorkflow).toHaveBeenCalledOnce();
  });

  it("does not give a perfect score for missing or empty source", async () => {
    vi.mocked(listProjectFiles).mockResolvedValue([
      page("   "), { path: "README.md", content: "Notes" } as ProjectFile,
    ]);
    expect(await (await report()).json()).toMatchObject({ score: 0, readyToPublish: false, checkedFileCount: 0 });
    expect((await publish()).status).toBe(409);
    expect(updateProject).not.toHaveBeenCalled();
  });

  it("fails closed if a stored secret could not be decrypted or the check failed", async () => {
    vi.mocked(listSecretNames).mockResolvedValue([{ name: "MISSING" } as ProjectSecret]);
    expect((await report()).status).toBe(503);
    expect((await publish()).status).toBe(503);
    vi.mocked(getDecryptedSecrets).mockRejectedValue(new Error("private diagnostic"));
    const response = await publish();
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain("private diagnostic");
    expect(updateProject).not.toHaveBeenCalled();
  });

  it("rejects a build in progress without reading source or changing status", async () => {
    vi.mocked(getProject).mockResolvedValue({ ...project, status: "building" });
    expect((await publish()).status).toBe(409);
    expect(listProjectFiles).not.toHaveBeenCalled();
    expect(updateProject).not.toHaveBeenCalled();
  });

  it("does not inspect projects belonging to another user", async () => {
    vi.mocked(getProject).mockResolvedValue(null);
    expect((await report()).status).toBe(404);
    expect((await publish()).status).toBe(404);
    expect(getDecryptedSecrets).not.toHaveBeenCalled();
    expect(listProjectFiles).not.toHaveBeenCalled();
  });
});
