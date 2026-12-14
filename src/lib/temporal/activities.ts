import { openTurn } from "./run-checkpoint";
import { isSecretsEncryptionConfigured } from "../secrets-crypto";
import { Context, heartbeat } from "@temporalio/activity";
import { ApplicationFailure } from "@temporalio/common";
import { runAgent } from "@/lib/ai/runner";
import { deployPublishedApp } from "@/lib/daytona";
import { verifyProjectDomains } from "@/lib/dns";
import {
  appendAgentRunEvent,
  readAgentCheckpoint,
  saveAgentCheckpoint,
  clearAgentCheckpoint,
  createMessage,
  getAgentRun,
  getAttachment,
  getLatestAgentRunEvent,
  getMessage,
  getProject,
  getSkillsByNames,
  listMessages,
  releaseRunHold,
  updateAgentRun,
  updateProject,
} from "@/lib/store";
import type { AgentEvent, Attachment } from "@/lib/types";
import type { AgentRunWorkflowInput, PublishProjectWorkflowInput } from "./workflows";

function publicAgentError(error: unknown) {
  const status = typeof error === "object" && error && "status" in error ? Number(error.status) : undefined;
  if (status === 401) return "The AI model provider rejected the configured API key. Check the server model configuration and try again.";
  if (status === 403) return "The model provider blocked the request. Check the endpoint access policy and try again.";
  if (status === 429) return "The model provider rate limit was reached after automatic retries. Wait a moment, then retry.";
  const message = error instanceof Error ? error.message : "";
  if (/stream stalled|did not start responding|exceeded .* turn limit|502|503|504|524/i.test(message)) {
    return "The AI model connection timed out after automatic retries. Saved file changes are intact; retry to continue.";
  }
  if (/development server did not start|dependency installation failed|trying to use TypeScript/i.test(message)) {
    return "The generated preview could not start, but the files were saved. Ask Cognix to repair the preview.";
  }
  return message.slice(0, 500) || "The build paused unexpectedly. Try again.";
}

async function resolveAttachments(ids: string[], ownerId: string, projectId: string) {
  const items = await Promise.all(ids.map((id) => getAttachment(id, ownerId)));
  const attachments = items.filter(
    (attachment): attachment is Attachment => attachment?.projectId === projectId,
  );
  if (attachments.length !== ids.length) {
    throw new Error("One or more run attachments are no longer available.");
  }
  return attachments;
}

export async function executeAgentRunActivity(input: AgentRunWorkflowInput): Promise<void> {
  const run = await getAgentRun(input.runId);
  if (!run) throw new Error(`Agent run ${input.runId} does not exist.`);
  if (run.status === "completed" || run.status === "cancelled") return;
  if (run.status === "failed") {
    throw ApplicationFailure.nonRetryable(run.error || "Build failed. Retry from the workspace.", "CognixAgentRunFailed");
  }
  const latestPersistedEvent = await getLatestAgentRunEvent(run.id);
  if (latestPersistedEvent?.event.type === "done") {
    await updateAgentRun(run.id, {
      status: "completed",
      completedAt: new Date().toISOString(),
      error: null,
    });
    return;
  }

  // A worker can exit between persisting the terminal event and updating the run row.
  // Never re-enter the agent after a terminal event or a pending cancellation.
  if (latestPersistedEvent?.event.type === "error" || run.status === "cancel_requested") {
    const cancelled = run.status === "cancel_requested";
    if (cancelled && run.attempt === 0 && run.reservedCreditsHundredths > 0) await releaseRunHold(run);
    const message = latestPersistedEvent?.event.type === "error" ? latestPersistedEvent.event.message : "Build cancelled.";
    const project = await getProject(run.projectId, run.ownerId);
    if (project) {
      await updateProject(project.id, run.ownerId, {
        status: project.publishedAt ? "published" : cancelled ? "draft" : "error",
      });
    }
    if (latestPersistedEvent?.event.type !== "error") {
      await appendAgentRunEvent(run.id, { type: "error", message });
    }
    await updateAgentRun(run.id, {
      status: cancelled ? "cancelled" : "failed", completedAt: new Date().toISOString(),
      error: cancelled ? null : message,
    });
    if (cancelled) return;
    throw ApplicationFailure.nonRetryable(message, "CognixAgentRunFailed");
  }
  const project = await getProject(run.projectId, run.ownerId);
  const userMessage = run.userMessageId
    ? await getMessage(run.userMessageId, run.projectId)
    : null;
  if (!project || !userMessage || userMessage.role !== "user") {
    throw new Error("The durable run context is incomplete.");
  }

  const [history, attachments, skills] = await Promise.all([
    listMessages(run.projectId),
    resolveAttachments(run.input.attachmentIds, run.ownerId, run.projectId),
    getSkillsByNames(run.ownerId, run.input.skillNames),
  ]);
  const startedAt = new Date().toISOString();
  const attempt = run.attempt + 1;
  const claimed = await updateAgentRun(run.id, {
    status: "running", attempt, startedAt: run.startedAt ?? startedAt, error: null,
  }, run.attempt);
  if (!claimed) throw new Error("Run ownership changed before worker startup.");
  await updateProject(project.id, run.ownerId, { status: "building" });

  let terminalEventPersisted = false;
  let heartbeatError: unknown;
  let pendingTokenText = "";
  let tokenFlushTimer: ReturnType<typeof setTimeout> | null = null;
  let eventWriteChain = Promise.resolve();
  const heartbeatTimer = setInterval(() => {
    try {
      heartbeat({ runId: run.id, type: "running" });
    } catch (error) {
      heartbeatError = error;
    }
  }, 15_000);
  const writeEvent = (event: AgentEvent) => {
    eventWriteChain = eventWriteChain.then(async () => {
      await appendAgentRunEvent(run.id, event);
      terminalEventPersisted ||= event.type === "done" || event.type === "error";
    });
    return eventWriteChain;
  };
  const flushTokens = () => {
    if (tokenFlushTimer) {
      clearTimeout(tokenFlushTimer);
      tokenFlushTimer = null;
    }
    if (!pendingTokenText) return eventWriteChain;
    const value = pendingTokenText;
    pendingTokenText = "";
    return writeEvent({ type: "token", value });
  };
  const emit = async (event: AgentEvent) => {
    if (heartbeatError) throw heartbeatError;
    heartbeat({ runId: run.id, type: event.type });
    if (event.type === "token") {
      pendingTokenText += event.value;
      if (pendingTokenText.length >= 2_048) {
        await flushTokens();
      } else if (!tokenFlushTimer) {
        tokenFlushTimer = setTimeout(() => {
          void flushTokens().catch((error) => {
            heartbeatError = error;
          });
        }, 150);
      }
      return;
    }
    await flushTokens();
    await writeEvent(event);
  };

  try {
    heartbeat({ runId: run.id, type: "started" });
    const prior = run.attempt > 0 ? await readAgentCheckpoint(run.id) : null;
    if (run.attempt > 0 && !prior && latestPersistedEvent) {
      throw new Error("No safe checkpoint is available. Inspect the latest workspace changes before continuing.");
    }
    if (prior && prior.phase !== "ready" && run.reservedCreditsHundredths > 0) {
      // A previously queued or posted charge takes precedence over this release.
      await releaseRunHold(run);
    }
    const resume = prior ? openTurn(run.id, prior) : undefined;
    await runAgent({
      resume,
      checkpoint: isSecretsEncryptionConfigured ? (phase, payload) =>
        saveAgentCheckpoint(run.id, attempt, phase, payload) : undefined,
      project,
      prompt: userMessage.content,
      history: history.filter((message) => message.id !== userMessage.id),
      attachments,
      visualSelections: run.input.visualSelections,
      skills,
      approvalMode: run.input.approvalMode,
      chatMode: run.input.chatMode,
      reservedCreditsHundredths: run.reservedCreditsHundredths,
      durableRunId: run.id,
      emit,
    });
    await flushTokens();
    await eventWriteChain;
    await updateAgentRun(run.id, {
      status: "completed",
      completedAt: new Date().toISOString(),
      error: null,
    });
  } catch (error) {
    // Drain buffered tokens first so a trailing token cannot obscure the terminal event.
    await flushTokens().catch(() => undefined);
    if (terminalEventPersisted) throw error;
    const latestRun = await getAgentRun(run.id);
    if (latestRun && latestRun.attempt !== attempt) throw error;
    const cancelled = latestRun?.status === "cancel_requested";
    const message = cancelled ? "Build cancelled." : publicAgentError(error);
    await appendAgentRunEvent(run.id, { type: "error", message });
    terminalEventPersisted = true;
    await Promise.allSettled([
      updateProject(project.id, run.ownerId, {
        status: cancelled ? (project.publishedAt ? "published" : "draft") : project.publishedAt ? "published" : "error",
      }),
      createMessage(project.id, "assistant", message, { error: true, agentRunId: run.id }),
      updateAgentRun(run.id, {
        status: cancelled ? "cancelled" : "failed",
        completedAt: new Date().toISOString(),
        error: cancelled ? null : message,
      }),
    ]);
    if (cancelled) throw error;
    throw ApplicationFailure.nonRetryable(message, "CognixAgentRunFailed");
  } finally {
    await flushTokens().catch(() => undefined);
    await eventWriteChain.catch(() => undefined);
    clearInterval(heartbeatTimer);
    if (terminalEventPersisted) await clearAgentCheckpoint(run.id).catch(() => undefined);
    Context.current().log.info("Cognix agent Activity settled", { runId: run.id });
  }
}

export async function executePublishProjectActivity(input: PublishProjectWorkflowInput): Promise<void> {
  const project = await getProject(input.projectId, input.ownerId);
  if (!project) throw ApplicationFailure.nonRetryable("The project no longer exists.", "ProjectNotFound");
  if (project.publishedAt && project.publishSlug === input.slug && project.status === "published") return;

  let heartbeatError: unknown;
  const heartbeatTimer = setInterval(() => {
    try {
      heartbeat({ projectId: input.projectId, type: "publishing" });
    } catch (error) {
      heartbeatError = error;
    }
  }, 15_000);
  try {
    heartbeat({ projectId: input.projectId, type: "publishing" });
    await deployPublishedApp(project, input.slug);
    if (heartbeatError) throw heartbeatError;
    await updateProject(project.id, project.ownerId, {
      publishSlug: input.slug,
      publishedAt: new Date().toISOString(),
      status: "published",
    });
    await verifyProjectDomains(project.id).catch(() => undefined);
  } finally {
    clearInterval(heartbeatTimer);
  }
}

export async function finalizePublishFailureActivity(
  input: PublishProjectWorkflowInput & { errorType: string },
): Promise<void> {
  const project = await getProject(input.projectId, input.ownerId);
  if (!project || project.status !== "publishing") return;
  await Promise.allSettled([
    updateProject(project.id, project.ownerId, {
      publishSlug: input.previousPublishedAt ? input.previousPublishSlug : null,
      publishedAt: input.previousPublishedAt,
      status: "error",
    }),
    createMessage(
      project.id,
      "assistant",
      [
        "## Publication failed",
        "",
        "Cognix could not finish the production deployment after automatic retries.",
        "",
        `Failure category: ${input.errorType.slice(0, 100)}`,
        "",
        "Fix the build issue, then publish again.",
      ].join("\n"),
      { error: true, temporalWorkflow: "publish" },
    ),
  ]);
}
