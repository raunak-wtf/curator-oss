import { createHash, randomBytes } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("COGNIX_SECRETS_KEY", randomBytes(32).toString("base64"));
  vi.stubEnv("APP_BASE_URL", "https://builder.example.test");
  vi.stubEnv("GITHUB_CLIENT_ID", "fixture");
  vi.stubEnv("GITHUB_CLIENT_SECRET", "fixture");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("binds the GitHub token exchange to the initial browser challenge and callback", async () => {
  const { beginGitHubAuthorization, verifyGitHubCallback, exchangeGitHubCode } = await import("./oauth");
  const { url, cookie } = beginGitHubAuthorization("owner", "/projects/one");
  const query = new URL(url).searchParams;
  const flow = verifyGitHubCallback(cookie, { state: query.get("state"), ownerId: "owner" });
  expect(flow.returnTo).toBe("/projects/one");
  const send = vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    expect(body.redirect_uri).toBe("https://builder.example.test/api/github/callback");
    expect(body.redirect_uri).toBe(query.get("redirect_uri"));
    expect(createHash("sha256").update(body.code_verifier).digest("base64url")).toBe(query.get("code_challenge"));
    return Response.json({ access_token: "example", scope: "repo" });
  });
  vi.stubGlobal("fetch", send);
  await expect(exchangeGitHubCode("fixture", flow.verifier)).resolves.toMatchObject({ accessToken: "example" });
  expect(send).toHaveBeenCalledOnce();
});

it("rejects changed account, state and expired authorization", async () => {
  const { beginGitHubAuthorization, verifyGitHubCallback } = await import("./oauth");
  vi.useFakeTimers();
  const { url, cookie, maxAgeSeconds } = beginGitHubAuthorization("owner", "/");
  const state = new URL(url).searchParams.get("state");
  expect(() => verifyGitHubCallback(cookie, { state, ownerId: "other" })).toThrow();
  expect(() => verifyGitHubCallback(cookie, { state: "other", ownerId: "owner" })).toThrow();
  vi.advanceTimersByTime(maxAgeSeconds * 1000 + 1);
  expect(() => verifyGitHubCallback(cookie, { state, ownerId: "owner" })).toThrow(/expired/);
});
