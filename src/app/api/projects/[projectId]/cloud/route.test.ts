import { beforeEach, describe, expect, it, vi } from "vitest";
import { ensureProjectStorageBucket } from "@/lib/cloud/bucketline";
import { ensureProjectNeonDatabase } from "@/lib/cloud/neon";
import { upsertSecret } from "@/lib/store";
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
  getProject: async () => ({ id: "app", ownerId: "owner" }),
  updateProjectCloud: async (_id: string, patch: object) => patch,
  getProjectCloud: async () => null,
  listSecretNames: async () => [],
  upsertSecret: vi.fn(),
}));

describe("project Cloud consent", () => {
  beforeEach(() => vi.clearAllMocks());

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
