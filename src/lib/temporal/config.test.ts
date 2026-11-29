import { afterEach, describe, expect, it, vi } from "vitest";
import { assertTemporalConfigured, getTemporalConfig, isTemporalEnabled } from "./config";

describe("Temporal configuration", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("stays disabled by default and supports local development", () => {
    vi.stubEnv("COGNIX_TEMPORAL_ENABLED", "");
    vi.stubEnv("TEMPORAL_ADDRESS", "");
    vi.stubEnv("TEMPORAL_NAMESPACE", "");
    vi.stubEnv("TEMPORAL_API_KEY", "");
    vi.stubEnv("TEMPORAL_TLS", "");
    expect(isTemporalEnabled()).toBe(false);
    expect(getTemporalConfig()).toMatchObject({
      address: "127.0.0.1:7233",
      namespace: "default",
      tls: false,
      agentTaskQueue: "cognix-agent-runs",
      publishTaskQueue: "cognix-publish-jobs",
    });
  });

  it("infers TLS from a Cloud API key", () => {
    vi.stubEnv("COGNIX_TEMPORAL_ENABLED", "true");
    vi.stubEnv("TEMPORAL_ADDRESS", "namespace.account.tmprl.cloud:7233");
    vi.stubEnv("TEMPORAL_NAMESPACE", "namespace.account");
    vi.stubEnv("TEMPORAL_API_KEY", "secret-value");
    vi.stubEnv("TEMPORAL_TLS", "");
    expect(isTemporalEnabled()).toBe(true);
    expect(assertTemporalConfigured()).toMatchObject({ tls: true, apiKey: "secret-value" });
  });

  it("rejects TLS configuration without an API key", () => {
    vi.stubEnv("TEMPORAL_TLS", "true");
    vi.stubEnv("TEMPORAL_API_KEY", "");
    expect(() => assertTemporalConfigured()).toThrow("TEMPORAL_API_KEY");
  });
});
