import { beforeEach, describe, expect, it, vi } from "vitest";
import { checkCloudServices } from "./health";
import { inspectProjectTables } from "./neon";
import { listProjectBuckets } from "./bucketline";
import { verifyResendApiKey } from "./resend";

vi.mock("./neon", () => ({ inspectProjectTables: vi.fn() }));
vi.mock("./bucketline", () => ({ isBucketlineConfigured: () => true, listProjectBuckets: vi.fn() }));
vi.mock("./resend", () => ({ verifyResendApiKey: vi.fn() }));

describe("read-only Cloud service checks", () => {
  beforeEach(() => vi.resetAllMocks());
  it("skips unconfigured providers", async () => {
    await checkCloudServices("p", {});
    for (const probe of [inspectProjectTables, listProjectBuckets, verifyResendApiKey]) expect(probe).not.toHaveBeenCalled();
  });
  it("isolates provider errors and returns only fixed summaries", async () => {
    vi.mocked(inspectProjectTables).mockRejectedValue(Error("private"));
    vi.mocked(listProjectBuckets).mockResolvedValue([{ name: "private" }] as Awaited<ReturnType<typeof listProjectBuckets>>);
    vi.mocked(verifyResendApiKey).mockResolvedValue({ restrictedKey: true, domains: [] });
    const result = await checkCloudServices("p", {
      DATABASE_URL: "private", BETTER_AUTH_SECRET: "private", S3_BUCKET: "private",
      RESEND_API_KEY: "private", EMAIL_FROM: "App <user@example.org>",
    });
    expect(result.database).toMatch(/failed/);
    expect(result.auth).toMatch(/database/);
    expect(result.storage).toBe("Bucket found");
    expect(result.email).toMatch(/Restricted/);
    expect(JSON.stringify(result)).not.toContain("private");
  });
  it("distinguishes a connected empty database from a complete auth schema", async () => {
    vi.mocked(inspectProjectTables).mockResolvedValue([]);
    const secrets = { DATABASE_URL: "private", BETTER_AUTH_SECRET: "private" };
    expect(await checkCloudServices("p", secrets)).toMatchObject({ database: "Connected", auth: "Review authentication tables" });
    vi.mocked(inspectProjectTables).mockResolvedValue(["user","session","account","verification"].map(name =>
      ({ schema: "public", name, columns: [], estimatedRows: 0 })));
    expect((await checkCloudServices("p", secrets)).auth).toBe("Core tables found");
  });
});
