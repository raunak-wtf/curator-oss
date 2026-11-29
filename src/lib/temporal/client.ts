import { Client, Connection } from "@temporalio/client";
import { WorkflowIdConflictPolicy } from "@temporalio/common";
import { assertTemporalConfigured } from "./config";
import { agentRunWorkflow, publishProjectWorkflow, type PublishProjectWorkflowInput } from "./workflows";

type TemporalClientState = {
  clientPromise?: Promise<Client>;
};

declare global {
  var __cognixTemporalClientState: TemporalClientState | undefined;
}

const state =
  globalThis.__cognixTemporalClientState ??
  (globalThis.__cognixTemporalClientState = {});

async function createClient() {
  const config = assertTemporalConfigured();
  const connection = await Connection.connect({
    address: config.address,
    ...(config.tls ? { tls: true } : {}),
    ...(config.apiKey ? { apiKey: config.apiKey } : {}),
  });
  return new Client({ connection, namespace: config.namespace });
}

export function getTemporalClient() {
  state.clientPromise ??= createClient().catch((error) => {
    state.clientPromise = undefined;
    throw error;
  });
  return state.clientPromise;
}

export async function startAgentRunWorkflow(input: { runId: string; workflowId: string }) {
  const config = assertTemporalConfigured();
  const client = await getTemporalClient();
  const handle = await client.workflow.start(agentRunWorkflow, {
    args: [{ runId: input.runId }],
    taskQueue: config.agentTaskQueue,
    workflowId: input.workflowId,
  });
  return { workflowId: handle.workflowId, runId: handle.firstExecutionRunId };
}

export async function cancelAgentRunWorkflow(workflowId: string) {
  const client = await getTemporalClient();
  await client.workflow.getHandle(workflowId).cancel();
}

export function publishWorkflowId(projectId: string) {
  return `cognix-publish-${projectId}`;
}

export async function startPublishProjectWorkflow(input: PublishProjectWorkflowInput) {
  const config = assertTemporalConfigured();
  const client = await getTemporalClient();
  const handle = await client.workflow.start(publishProjectWorkflow, {
    args: [input],
    taskQueue: config.publishTaskQueue,
    workflowId: publishWorkflowId(input.projectId),
    workflowIdConflictPolicy: WorkflowIdConflictPolicy.USE_EXISTING,
  });
  return { workflowId: handle.workflowId, runId: handle.firstExecutionRunId };
}

export async function cancelPublishProjectWorkflow(projectId: string) {
  const client = await getTemporalClient();
  await client.workflow.getHandle(publishWorkflowId(projectId)).cancel();
}
