import { ActivityCancellationType, CancellationScope, isCancellation, patched, proxyActivities } from "@temporalio/workflow";
import type * as activities from "./activities";

export type AgentRunWorkflowInput = { runId: string };
export type PublishProjectWorkflowInput = {
  projectId: string;
  ownerId: string;
  slug: string;
  previousPublishSlug: string | null;
  previousPublishedAt: string | null;
};

const { executeAgentRunActivity } = proxyActivities<typeof activities>({
  startToCloseTimeout: "45 minutes",
  scheduleToCloseTimeout: "60 minutes",
  heartbeatTimeout: "5 minutes",
  // Keep the project locked until the current worker acknowledges cancellation.
  cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
  retry: {
    initialInterval: "5 seconds",
    backoffCoefficient: 2,
    maximumInterval: "1 minute",
    maximumAttempts: 3,
  },
});

const { finalizeAgentRunFailureActivity } = proxyActivities<typeof activities>({
  startToCloseTimeout: "1 minute",
  scheduleToCloseTimeout: "30 minutes",
  retry: { initialInterval: "2 seconds", maximumInterval: "1 minute" },
});

/**
 * The history intentionally contains only an opaque run ID. Customer prompts, source code,
 * tool output, and credentials are loaded by the Activity from Cognix's own data stores.
 */
export async function agentRunWorkflow(input: AgentRunWorkflowInput): Promise<void> {
  try {
    await executeAgentRunActivity(input);
  } catch (error) {
    // Replays of already-closed workflows have no cleanup command in their history.
    if (patched("agent-terminal-recovery-v1")) {
      const result = await CancellationScope.nonCancellable(() =>
        finalizeAgentRunFailureActivity({ runId: input.runId, cancelled: isCancellation(error) }),
      );
      if (result === "completed") return;
    }
    throw error;
  }
}

const { executePublishProjectActivity, finalizePublishFailureActivity } = proxyActivities<typeof activities>({
  startToCloseTimeout: "30 minutes",
  scheduleToCloseTimeout: "45 minutes",
  heartbeatTimeout: "2 minutes",
  retry: {
    initialInterval: "10 seconds",
    backoffCoefficient: 2,
    maximumInterval: "2 minutes",
    maximumAttempts: 3,
  },
});

export async function publishProjectWorkflow(input: PublishProjectWorkflowInput): Promise<void> {
  try {
    await executePublishProjectActivity(input);
  } catch (error) {
    await finalizePublishFailureActivity({
      ...input,
      errorType: error instanceof Error ? error.name : "PublishError",
    });
    throw error;
  }
}
