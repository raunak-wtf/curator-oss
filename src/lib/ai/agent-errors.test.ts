import { describe, expect, it } from "vitest";
import { describeAgentError, publicAgentError } from "./agent-errors";
import { ModelStreamTimeoutError } from "./model-stream";

const apiError = (status: number, message: string, extra: Record<string, unknown> = {}) =>
  Object.assign(new Error(message), { name: "InternalServerError", status, ...extra });

describe("publicAgentError", () => {
  it("names provider 5xx rejections instead of calling them timeouts", () => {
    const message = publicAgentError(apiError(503, "503 status code (no body)"));
    expect(message).toContain("The AI provider rejected the request (HTTP 503)");
    expect(message).toContain("Wait a minute, then continue the build.");
    expect(message).not.toContain("timed out");
  });

  it("reads a leading 5xx code when the status field is missing", () => {
    expect(publicAgentError(new Error("503 status code (no body)"))).toContain("AI provider rejected the request (HTTP 503)");
    expect(publicAgentError(new Error("upstream returned 524"))).not.toContain("timed out");
  });

  it("keeps timeout copy for real stream timeouts", () => {
    expect(publicAgentError(new ModelStreamTimeoutError("chunk_stall_timeout", "Model stream stalled without new tokens.")))
      .toContain("timed out");
    expect(publicAgentError(new Error("Model took too long to start responding."))).toContain("timed out");
  });

  it("maps rate limits and auth failures", () => {
    expect(publicAgentError(apiError(429, "429 Too many requests"))).toBe(
      "The model provider rate limit was reached after automatic retries. Wait a minute, then continue the build.",
    );
    expect(publicAgentError(apiError(401, "401 Unauthorized"))).toContain("rejected the configured API key");
  });

  it("keeps preview, disconnect and fallback copy", () => {
    expect(publicAgentError(new Error("The development server did not start"))).toContain("preview could not start");
    expect(publicAgentError(new Error("Invalid state: controller is already closed"))).toContain("browser disconnected");
    expect(publicAgentError(new Error("x".repeat(900)))).toHaveLength(500);
  });
});

describe("describeAgentError", () => {
  it("returns redacted log details", () => {
    const details = describeAgentError(apiError(502, "502 Bad gateway for Bearer secret.token-value", {
      requestID: "req_9", error: { message: "gateway rejected sk-abcdef1234567890" },
    }));
    expect(details).toMatchObject({ name: "InternalServerError", status: 502, requestId: "req_9" });
    expect(details.message).toContain("Bearer [redacted]");
    expect(details.message).not.toContain("secret.token-value");
    expect(details.message).not.toContain("abcdef1234567890");
    expect(details.message.length).toBeLessThanOrEqual(500);
  });
});
