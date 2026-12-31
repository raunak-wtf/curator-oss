import { openTurn } from "./run-checkpoint";
import { isSecretsEncryptionConfigured } from "../secrets-crypto";
import { Context, heartbeat } from "@temporalio/activity";
import { ApplicationFailure } from "@temporalio/common";
import { runAgent } from "@/lib/ai/runner";
import { continuationFromError, type ContinuationRecord } from "@/lib/ai/continuation";
import { describeAgentError, publicAgentError } from "@/lib/ai/agent-errors";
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
import type { AgentEvent, AgentRun, Attachment } from "@/lib/types";
import type { AgentRunWorkflowInput, PublishProjectWorkflowInput } from "./workflows";

const cancellationMessage = "Build cancelled. Send another prompt to continue.";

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

async function recoverCompletedRun(run: AgentRun) {
  await updateAgentRun(run.id, {
    status: "completed",
    completedAt: new Date().toISOString(),
    error: null,
  });
  await clearAgentCheckpoint(run.id).catch(() => undefined);
}

/** Write the event first for redelivery and release the active-project lock last. */
async function finishInterruptedRun(
  run: AgentRun,
  cancelled: boolean,
  message: string,
  eventPersisted: boolean,
  continuation?: ContinuationRecord | null,
) {
  if (!eventPersisted) await appendAgentRunEvent(run.id, { type: "error", message });
  // Settlement is keyed by run ID. Any charge already queued by the agent takes precedence.
  if (run.reservedCreditsHundredths > 0) await releaseRunHold(run);
  const project = await getProject(run.projectId, run.ownerId);
  if (project) {
    const alreadySaved = eventPersisted && (await listMessages(project.id)).some(
      item => item.role === "assistant" && item.metadata?.agentRunId === run.id,
    );
    if (!alreadySaved) {
      await createMessage(project.id, "assistant", message, {
        error: true, agentRunId: run.id, ...(continuation ? { continuation } : {}),
      });
    }
    await updateProject(project.id, run.ownerId, {
      status: project.publishedAt ? "published" : cancelled ? (project.previewUrl ? "ready" : "draft") : "error",
    });
  }
  await updateAgentRun(run.id, {
    status: cancelled ? "cancelled" : "failed", completedAt: new Date().toISOString(),
    error: cancelled ? null : message,
  });
  await clearAgentCheckpoint(run.id).catch(() => undefined);
}

/**
 * The activity body may never start (queued cancellation), fail during setup, or
 * exhaust its heartbeat retries. Recover without replaying any user or tool work.
 */
export async function finalizeAgentRunFailureActivity(input: AgentRunWorkflowInput & { cancelled: boolean }) {
  const run = await getAgentRun(input.runId);
  if (!run) return "missing";
  if (run.status === "completed" || run.status === "cancelled" || run.status === "failed") return run.status;
  const last = (await getLatestAgentRunEvent(run.id))?.event;
  if (last?.type === "done") {
    await recoverCompletedRun(run);
    return "completed";
  }
  const cancelled = input.cancelled || run.status === "cancel_requested";
  const message = last?.type === "error" ? last.message : cancelled
    ? cancellationMessage
    : "The build worker stopped after automatic retries. Review the saved changes and retry the build.";
  await finishInterruptedRun(run, cancelled, message, last?.type === "error");
  return cancelled ? "cancelled" : "failed";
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
    await recoverCompletedRun(run);
    return;
  }

  // A worker can exit between persisting the terminal event and updating the run row.
  // Never re-enter the agent after a terminal event or a pending cancellation.
  if (latestPersistedEvent?.event.type === "error" || run.status === "cancel_requested") {
    const cancelled = run.status === "cancel_requested";
    const message = latestPersistedEvent?.event.type === "error" ? latestPersistedEvent.event.message
      : cancellationMessage;
    await finishInterruptedRun(run, cancelled, message, latestPersistedEvent?.event.type === "error");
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
  const signal = Context.current().cancellationSignal;
  // Heartbeats send the cancellation request to the SDK but do not throw it.
  // Worker shutdown/timeouts are different signals and may trigger safe redelivery.
  const cancellationRequested = () => signal?.aborted && signal.reason?.message === "CANCELLED";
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
    if (cancellationRequested() && event.type !== "done") signal.throwIfAborted();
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
    if (cancellationRequested()) signal.throwIfAborted();
    const prior = run.attempt > 0 ? await readAgentCheckpoint(run.id) : null;
    if (run.attempt > 0 && !prior && latestPersistedEvent) {
      throw new Error("No safe checkpoint is available. Inspect the latest workspace changes before continuing.");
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
    const cancelled = latestRun?.status === "cancel_requested" || cancellationRequested();
    if (!cancelled) console.error("agent.run_failed", { runId: run.id, projectId: project.id, ...describeAgentError(error) });
    const message = cancelled ? cancellationMessage : publicAgentError(error);
    const continuation = continuationFromError(error);
    await finishInterruptedRun(run, cancelled, message, false, continuation);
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
