import { describe, expect, it, vi } from "vitest";
import { checkSchemaTables, settleUsage } from "./run-safety";
import { assertBuildModeCommandAllowed } from "./cloud-stack-policy";
import { projectAuthOrigins } from "../project-auth-origins";
import { PROFILE_OVERLAYS } from "../scaffold/profiles";

describe("agent safety checks", () => {
  it("distinguishes unreachable, empty and matching databases", async () => {
    expect(await checkSchemaTables(["notes"], async () => { throw Error("private"); })).toMatch(/inspection failed/);
    expect(await checkSchemaTables(["notes"], async () => [])).toMatch(/Missing database tables: notes/);
    expect(await checkSchemaTables(["notes"], async () => [{ name: "notes" }])).toBeNull();
  });

  it.each(["npx drizzle-kit push --force", "cd app && pnpm drizzle-kit@latest push --force", "npm run db:push"])("rejects %s", command => {
    expect(() => assertBuildModeCommandAllowed(command, true)).toThrow(/schema pushes/);
    expect(() => assertBuildModeCommandAllowed("npx drizzle-kit migrate", true)).not.toThrow();
  });

  it("restricts the scaffold to server-provided origins and versioned migrations", () => {
    const source = JSON.stringify(PROFILE_OVERLAYS);
    expect(source).toContain("COGNIX_AUTH_ORIGINS");
    expect(source).toContain("drizzle-kit migrate");
    expect(source).not.toMatch(/drizzle-kit push --force|trustedOrigins: \(request\)/);
  });

  it("excludes pending, revoked, foreign and wildcard origins", () => {
    const project = { id: "app", publishSlug: "notes", publishedAt: "today" };
    const domain = { projectId: "app", status: "active" as const, verifiedAt: "today", hostname: "notes.example.org" };
    const result = projectAuthOrigins(project, [domain, { ...domain, hostname: "pending.example.org", status: "pending" },
      { ...domain, hostname: "old.example.org", verifiedAt: null },
      { ...domain, hostname: "other.example.org", projectId: "other" }], "https://*.example.org");
    expect(result).toContain("https://notes.example.org");
    expect(result).not.toMatch(/pending|old\.|other\.|\*/);
    expect(projectAuthOrigins({ ...project, publishedAt: null }, [domain])).not.toContain(domain.hostname);
  });

  it("reuses one ledger key after a lost acknowledgement", async () => {
    const write = vi.fn().mockRejectedValueOnce(Error()).mockResolvedValueOnce({});
    const entry = { idempotencyKey: "run-1" };
    await settleUsage(entry, write);
    expect(write.mock.calls).toEqual([[entry], [entry]]);
  });

  it("reports exhausted settlement retries without exposing provider errors", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const write = vi.fn().mockRejectedValue(Error("private"));
      await expect(settleUsage({ idempotencyKey: "run-2" }, write)).rejects.toThrow(/confirm credit/);
      expect(write).toHaveBeenCalledTimes(3);
      expect(JSON.stringify(spy.mock.calls)).not.toContain("private");
    } finally { spy.mockRestore(); }
  });
});
