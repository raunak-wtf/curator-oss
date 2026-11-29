import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  startAgentRunWorkflow,
  startPublishProjectWorkflow,
  TEMPORAL_WORKFLOW_TYPES,
} from "./client";

const previousEnv = { ...process.env };

describe("Temporal client workflow types", () => {
  const start = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.COGNIX_TEMPORAL_ENABLED = "true";
    process.env.TEMPORAL_ADDRESS = "temporal.example:7233";
    process.env.TEMPORAL_NAMESPACE = "cognix.test";
    process.env.TEMPORAL_API_KEY = "test-api-key";
    process.env.TEMPORAL_AGENT_TASK_QUEUE = "agent-runs";
    process.env.TEMPORAL_PUBLISH_TASK_QUEUE = "publish-jobs";
    start.mockImplementation(async (workflowType: string, options: { workflowId: string }) => ({
      workflowId: options.workflowId,
      firstExecutionRunId: `${workflowType}-run`,
    }));
    globalThis.__cognixTemporalClientState!.clientPromise = Promise.resolve({
      workflow: { start },
    } as never);
  });

  afterEach(() => {
    process.env = { ...previousEnv };
    globalThis.__cognixTemporalClientState!.clientPromise = undefined;
  });

  it("starts agent runs with an explicit type that cannot be changed by minification", async () => {
    const result = await startAgentRunWorkflow({ runId: "durable-run", workflowId: "agent-workflow" });

    expect(start).toHaveBeenCalledWith(
      TEMPORAL_WORKFLOW_TYPES.agentRun,
      expect.objectContaining({
        args: [{ runId: "durable-run" }],
        taskQueue: "agent-runs",
        workflowId: "agent-workflow",
      }),
    );
    expect(result.runId).toBe("agentRunWorkflow-run");
  });

  it("starts publish jobs with the exported publish workflow type", async () => {
    await startPublishProjectWorkflow({
      projectId: "project-id",
      ownerId: "owner-id",
      slug: "my-app",
      previousPublishSlug: null,
      previousPublishedAt: null,
    });

    expect(start).toHaveBeenCalledWith(
      TEMPORAL_WORKFLOW_TYPES.publishProject,
      expect.objectContaining({
        taskQueue: "publish-jobs",
        workflowId: "cognix-publish-project-id",
      }),
    );
  });
});
