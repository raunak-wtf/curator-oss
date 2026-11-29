const DEFAULT_TASK_QUEUE = "cognix-agent-runs";
const DEFAULT_PUBLISH_TASK_QUEUE = "cognix-publish-jobs";

export type TemporalConfig = {
  address: string;
  namespace: string;
  apiKey?: string;
  tls: boolean;
  agentTaskQueue: string;
  publishTaskQueue: string;
};

function enabled(value: string | undefined) {
  return value === "1" || value?.toLowerCase() === "true";
}

export function getTemporalConfig(): TemporalConfig {
  const apiKey = process.env.TEMPORAL_API_KEY?.trim() || undefined;
  return {
    address: process.env.TEMPORAL_ADDRESS?.trim() || "127.0.0.1:7233",
    namespace: process.env.TEMPORAL_NAMESPACE?.trim() || "default",
    apiKey,
    tls: enabled(process.env.TEMPORAL_TLS) || Boolean(apiKey),
    agentTaskQueue: process.env.TEMPORAL_AGENT_TASK_QUEUE?.trim() || DEFAULT_TASK_QUEUE,
    publishTaskQueue: process.env.TEMPORAL_PUBLISH_TASK_QUEUE?.trim() || DEFAULT_PUBLISH_TASK_QUEUE,
  };
}

/** Temporal is opt-in until the database migration and a worker are deployed together. */
export function isTemporalEnabled() {
  return enabled(process.env.COGNIX_TEMPORAL_ENABLED);
}

export function assertTemporalConfigured() {
  const config = getTemporalConfig();
  if (!config.address || !config.namespace) {
    throw new Error("Temporal requires TEMPORAL_ADDRESS and TEMPORAL_NAMESPACE.");
  }
  if (config.tls && !config.apiKey) {
    throw new Error("Temporal Cloud requires TEMPORAL_API_KEY.");
  }
  return config;
}

export function isTemporalConfigured() {
  try {
    assertTemporalConfigured();
    return true;
  } catch {
    return false;
  }
}
