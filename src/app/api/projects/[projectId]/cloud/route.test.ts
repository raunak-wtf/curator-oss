import { beforeEach, describe, expect, it, vi } from "vitest";
import { ensureProjectStorageBucket } from "@/lib/cloud/bucketline";
import { ensureProjectNeonDatabase } from "@/lib/cloud/neon";
import { getProject, getProjectCloud, updateProjectCloud, upsertSecret } from "@/lib/store";
import { syncProjectEnv } from "@/lib/daytona";
import { PUT } from "./route";

vi.mock("@/lib/auth0", () => ({ requireViewer: async () => ({ id: "owner" }) }));
vi.mock("@/lib/secrets-crypto", () => ({ isSecretsEncryptionConfigured: true }));
vi.mock("@/lib/daytona", () => ({ syncProjectEnv: vi.fn() }));
vi.mock("@/lib/cloud/neon", () => ({
  ensureProjectNeonDatabase: vi.fn(async () => ({ created: true })),
  isNeonApiConfigured: () => true,
}));
vi.mock("@/lib/cloud/bucketline", () => ({
  ensureProjectStorageBucket: vi.fn(async () => ({ created: true })),
  isBucketlineConfigured: () => true,
}));
vi.mock("@/lib/store", () => ({
  getProject: vi.fn(async () => ({ id: "app", ownerId: "owner" })),
  updateProjectCloud: vi.fn(async (_id: string, patch: object) => patch),
  getProjectCloud: vi.fn(async () => null),
  listSecretNames: async () => [],
  upsertSecret: vi.fn(),
}));

describe("project Cloud consent", () => {
  beforeEach(() => vi.clearAllMocks());

  function activate() {
    return PUT(new Request("http://localhost", {
      method: "PUT", body: JSON.stringify({ enabled: true, features: ["auth", "storage"] }),
    }), { params: Promise.resolve({ projectId: "app" }) });
  }

  it("persists provisioning before setup and redacts provider errors", async () => {
    vi.mocked(ensureProjectNeonDatabase).mockRejectedValueOnce(Error("secret connection string"));
    const result = await (await activate()).json();
    expect(updateProjectCloud).toHaveBeenNthCalledWith(1, "app", expect.objectContaining({ status: "provisioning" }));
    expect(result).toMatchObject({ status: "error", enabled: false, setupSucceeded: false });
    expect(result.warning).toMatch(/Cloud Database/);
    expect(result.warning).not.toContain("secret");
    expect(upsertSecret).not.toHaveBeenCalled();
  });

  it("preserves an existing Cloud connection when adding storage fails", async () => {
    vi.mocked(getProjectCloud).mockResolvedValueOnce({ status: "ready" } as NonNullable<Awaited<ReturnType<typeof getProjectCloud>>>);
    vi.mocked(ensureProjectStorageBucket).mockRejectedValueOnce(Error());
    expect(await (await activate()).json()).toMatchObject({ enabled: true, setupSucceeded: false });
    expect(updateProjectCloud).toHaveBeenCalledWith("app", { status: "ready", lastError: expect.stringMatching(/Storage/) });
  });

  it("fails setup when a live sandbox cannot load the environment", async () => {
    vi.mocked(getProject).mockResolvedValueOnce({ id: "app", sandboxId: "box" } as NonNullable<Awaited<ReturnType<typeof getProject>>>);
    vi.mocked(syncProjectEnv).mockRejectedValueOnce(Error());
    expect(await (await activate()).json()).toMatchObject({ enabled: false, warning: expect.stringMatching(/workspace/) });
  });

  it.each([
    { enabled: true, features: undefined, db: 0, storage: 0, auth: 0 },
    { enabled: false, features: ["auth", "storage"], db: 0, storage: 0, auth: 0 },
    { enabled: true, features: ["email"], db: 0, storage: 0, auth: 0 },
    { enabled: true, features: ["storage"], db: 0, storage: 1, auth: 0 },
    { enabled: true, features: ["database"], db: 1, storage: 0, auth: 0 },
    { enabled: true, features: ["auth"], db: 1, storage: 0, auth: 1 },
  ])("handles enabled=$enabled and features=$features", async ({ enabled, features, db, storage, auth }) => {
    const response = await PUT(new Request("http://localhost", {
      method: "PUT",
      body: JSON.stringify({ enabled, features }),
    }), { params: Promise.resolve({ projectId: "app" }) });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ enabled });
    expect(ensureProjectNeonDatabase).toHaveBeenCalledTimes(db);
    expect(ensureProjectStorageBucket).toHaveBeenCalledTimes(storage);
    expect(upsertSecret).toHaveBeenCalledTimes(auth);
  });
});
