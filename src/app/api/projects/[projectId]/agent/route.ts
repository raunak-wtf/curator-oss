import { z } from "zod";
import { requireViewer } from "@/lib/auth0";
import { runAgent } from "@/lib/ai/runner";
import { continuationFromError } from "@/lib/ai/continuation";
import { describeAgentError, publicAgentError } from "@/lib/ai/agent-errors";
import { errorResponse, notFound } from "@/lib/http";
import { SKILLS_PER_PROMPT, skillReferences } from "@/lib/skills";
import {
  createAgentRun,
  createMessage,
  getAttachment,
  getActiveAgentRunForProject,
  getAgentRun,
  getLatestAgentRunEvent,
  getProject,
  getSkillsByNames,
  isDatabaseConfigured,
  listAgentRunEvents,
  listMessages,
  releaseRunHold,
  refundReservedCredits,
  requestAgentRunCancellation,
  reserveUserAgentCredits,
  updateAgentRun,
  updateProject,
} from "@/lib/store";
import { cancelAgentRunWorkflow, startAgentRunWorkflow } from "@/lib/temporal/client";
import { isTemporalEnabled } from "@/lib/temporal/config";
import type { AgentEvent, AgentRunStatus, Attachment, Message } from "@/lib/types";
import { visualSelectionsSchema } from "@/lib/visual-edit";

export const runtime = "nodejs";
export const maxDuration = 900;

declare global {
  var __cognixActiveProjectAgentRuns: Map<string, number> | undefined;
}

const activeProjectRuns =
  globalThis.__cognixActiveProjectAgentRuns ??
  (globalThis.__cognixActiveProjectAgentRuns = new Map<string, number>());

const RUN_LOCK_MAX_AGE_MS = 16 * 60_000;

type Context = { params: Promise<{ projectId: string }> };

const TERMINAL_RUN_STATUSES = new Set<AgentRunStatus>(["completed", "failed", "cancelled"]);

function alreadyRunning(runId?: string) {
  return Response.json({
    error: "A build is already running for this project. Wait for it to finish before sending another prompt.",
    ...(runId ? { runId } : {}),
  }, { status: 409 });
}

function durableAgentStream(request: Request, runId: string) {
  const encoder = new TextEncoder();
  const url = new URL(request.url);
  const cursor = Number(url.searchParams.get("after"));
  let afterId = Number.isSafeInteger(cursor) && cursor > 0 ? cursor : 0;
  let stopped = request.signal.aborted;
  let lastHeartbeatAt = 0;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const enqueue = (event: Record<string, unknown>) => {
        if (stopped) return;
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
        } catch {
          stopped = true;
        }
      };
      const close = () => {
        if (stopped) return;
        stopped = true;
        try {
          controller.close();
        } catch {
          // The browser may disconnect while the durable Workflow continues.
        }
      };
      const pump = async () => {
        let terminalRun: Awaited<ReturnType<typeof getAgentRun>> = null;
        try {
          while (!stopped) {
            const events = await listAgentRunEvents(runId, afterId, 200);
            for (const stored of events) {
              afterId = stored.id;
              enqueue({ ...stored.event, eventId: stored.id, runId });
              if (stored.event.type === "done" || stored.event.type === "error") return;
            }
            if (events.length === 200) continue;

            if (terminalRun) {
              // A reconnect at the terminal cursor must not replay the same event twice.
              const latest = await getLatestAgentRunEvent(runId);
              if (latest?.event.type === "done" || latest?.event.type === "error") {
                if (latest.id > afterId) enqueue({ ...latest.event, eventId: latest.id, runId });
              } else {
                // Legacy rows and workflow startup failures can have no terminal event.
                // A completed row alone cannot tell us if the build passed verification.
                const message = terminalRun.status === "cancelled"
                  ? "Build cancelled. Send another prompt to continue."
                  : terminalRun.status === "failed"
                    ? terminalRun.error || "The build stopped. Retry from the workspace."
                    : "The build ended without a saved result. Refresh the project to check the latest changes.";
                enqueue({ type: "error", message, runId });
              }
              return;
            }
            const run = await getAgentRun(runId);
            if (!run) {
              enqueue({ type: "error", message: "This build is no longer available. Refresh the project.", runId });
              return;
            }
            if (TERMINAL_RUN_STATUSES.has(run.status)) {
              // The worker may have committed the last batch between the event and status reads.
              // Drain once more from the cursor, including any full pages, before closing.
              terminalRun = run;
              continue;
            }
            if (Date.now() - lastHeartbeatAt >= 10_000) {
              lastHeartbeatAt = Date.now();
              enqueue({ type: "heartbeat", at: new Date().toISOString(), runId });
            }
            await new Promise((resolve) => setTimeout(resolve, 750));
          }
        } catch {
          // A failed poll is not a failed build. EOF without a terminal event lets the
          // browser reconnect from its cursor without exposing database errors.
          if (!stopped) console.warn("agent.stream_read_interrupted", { runId, afterId });
        } finally {
          close();
        }
      };
      if (stopped) return controller.close();
      request.signal.addEventListener("abort", close, { once: true });
      void pump().finally(() => request.signal.removeEventListener("abort", close));
    },
    cancel() {
      stopped = true;
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-store, no-cache, no-transform",
      "X-Accel-Buffering": "no",
      "X-Cognix-Agent-Run-Id": runId,
    },
  });
}

export async function POST(request: Request, context: Context) {
  let releaseLocalLock: (() => void) | undefined;
  let localStreamStarted = false;
  try {
    const viewer = await requireViewer();
    const { projectId } = await context.params;
    const project = await getProject(projectId, viewer.id);
    if (!project) return notFound();

    const temporalEnabled = isTemporalEnabled();
    if (temporalEnabled && !isDatabaseConfigured) {
      return Response.json(
        { error: "Durable builds require DATABASE_URL before COGNIX_TEMPORAL_ENABLED can be turned on." },
        { status: 503 },
      );
    }
    const body = z
      .object({
        prompt: z.string().trim().min(1).max(40_000),
        attachmentIds: z
          .array(z.string().uuid())
          .max(10)
          .optional()
          .default([]),
        visualSelections: visualSelectionsSchema.optional().default([]),
        /** Security mode: "review" makes file changes and commands wait for the user's approval. */
        approvalMode: z.enum(["auto", "review"]).optional().default("auto"),
        /** Build mode: "plan" inspects read-only and returns an implementation plan without modifying files. */
        chatMode: z.enum(["build", "plan"]).optional().default("build"),
      })
      .parse(await request.json());

    if (temporalEnabled) {
      const active = await getActiveAgentRunForProject(project.id, viewer.id);
      if (active) return alreadyRunning(active.id);
    } else {
      // Claim synchronously before the first asynchronous billing operation.
      const now = Date.now();
      const previous = activeProjectRuns.get(project.id);
      if (previous !== undefined && now - previous < RUN_LOCK_MAX_AGE_MS) return alreadyRunning();
      activeProjectRuns.set(project.id, now);
      releaseLocalLock = () => {
        if (activeProjectRuns.get(project.id) === now) activeProjectRuns.delete(project.id);
      };
    }

    const desiredHoldHundredths = project.mode !== "security" && body.chatMode === "plan" ? 100 : 50;
    const reservation = await reserveUserAgentCredits(viewer, desiredHoldHundredths);
    if (!reservation.allowed) {
      return Response.json(
        {
          error: reservation.message,
          code: reservation.reason === "credits_exhausted" ? "CREDITS_EXHAUSTED" : "SUBSCRIPTION_REQUIRED",
          billingUrl: "/billing",
        },
        { status: 402 },
      );
    }

    const reservedHundredths = reservation.reservedHundredths;

    let history: Message[];
    let skills;
    let resolvedAttachments: Attachment[];
    let userMessage: Pick<Message, "content" | "metadata">;
    try {
      // Durable workers load history when they start.
      history = temporalEnabled ? [] : await listMessages(project.id);
      skills = await getSkillsByNames(viewer.id, skillReferences(body.prompt).slice(0, SKILLS_PER_PROMPT));
      const requestedAttachmentIds = [...new Set(body.attachmentIds)];
      resolvedAttachments = (
        await Promise.all(requestedAttachmentIds.map((id) => getAttachment(id, viewer.id)))
      ).filter((attachment): attachment is Attachment => attachment?.projectId === project.id);
      if (resolvedAttachments.length !== requestedAttachmentIds.length) {
        await refundReservedCredits(viewer.id, reservedHundredths).catch(() => undefined);
        return Response.json(
          { error: "One or more attachments are unavailable. Remove them, upload again, and resend the prompt." },
          { status: 400 },
        );
      }
      const metadata = {
        attachmentIds: resolvedAttachments.map((item) => item.id),
        attachments: resolvedAttachments.map((item) => ({
          id: item.id,
          name: item.name,
          contentType: item.contentType,
          size: item.size,
        })),
        visualSelections: body.visualSelections,
        ...(project.mode !== "security" && body.chatMode === "plan" ? { chatMode: "plan" } : {}),
      };
      userMessage = { content: body.prompt, metadata };
      if (!temporalEnabled) await createMessage(project.id, "user", body.prompt, metadata);
    } catch (prepError) {
      await refundReservedCredits(viewer.id, reservedHundredths).catch(() => undefined);
      throw prepError;
    }

    if (temporalEnabled) {
      const runId = crypto.randomUUID();
      const workflowId = `cognix-agent-${runId}`;
      let durableRun;
      try {
        durableRun = await createAgentRun({
          id: runId,
          projectId: project.id,
          ownerId: viewer.id,
          userMessage,
          temporalWorkflowId: workflowId,
          mode: project.mode === "security" ? "security" : body.chatMode === "plan" ? "plan" : "build",
          input: {
            attachmentIds: resolvedAttachments.map((attachment) => attachment.id),
            visualSelections: body.visualSelections,
            skillNames: skills.map((skill) => skill.name),
            approvalMode: body.approvalMode,
            chatMode: body.chatMode,
          },
          reservedCreditsHundredths: reservedHundredths,
        });
      } catch {
        // A second tab/server can pass the preliminary check at the same instant.
        // The store rolls back the losing prompt, so only its reservation needs releasing.
        await refundReservedCredits(viewer.id, reservedHundredths);
        const active = await getActiveAgentRunForProject(project.id, viewer.id);
        if (active) return alreadyRunning(active.id);
        return Response.json({ error: "Could not queue this build. Retry from the workspace." }, { status: 503 });
      }
      try {
        const temporalRun = await startAgentRunWorkflow({ runId, workflowId });
        // The Workflow has already started; a transient metadata write must not refund its hold
        // or mark it failed while the worker is actively processing it.
        await updateAgentRun(runId, { temporalRunId: temporalRun.runId }).catch(() => undefined);
        return durableAgentStream(request, runId);
      } catch {
        // A lost Temporal start response must not fail/refund a run already claimed by a worker.
        const message = "The build worker could not start. Retry from the workspace.";
        const failed = await updateAgentRun(runId, {
          status: "failed", completedAt: new Date().toISOString(), error: message,
        }, 0);
        if (!failed) return durableAgentStream(request, runId);
        await releaseRunHold(durableRun);
        await createMessage(project.id, "assistant", message, { error: true, agentRunId: runId });
        return Response.json({ error: message }, { status: 503 });
      }
    }

    const encoder = new TextEncoder();
    let streamOpen = true;
    let heartbeat: ReturnType<typeof setInterval> | null = null;
    const stream = new ReadableStream({
      start(controller) {
        localStreamStarted = true;
        const emit = (event: AgentEvent) => {
          if (!streamOpen) return;
          try {
            controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
          } catch {
            streamOpen = false;
          }
        };

        heartbeat = setInterval(() => {
          emit({ type: "heartbeat", at: new Date().toISOString() });
        }, 10_000);

        void runAgent({
          project,
          prompt: body.prompt,
          history,
          attachments: resolvedAttachments,
          visualSelections: body.visualSelections,
          skills,
          approvalMode: body.approvalMode,
          chatMode: body.chatMode,
          reservedCreditsHundredths: reservedHundredths,
          emit,
        })
          .catch(async (error) => {
            console.error("agent.run_failed", { projectId: project.id, ...describeAgentError(error) });
            const message = publicAgentError(error);
            const continuation = continuationFromError(error);
            await Promise.allSettled([
              updateProject(project.id, viewer.id, { status: project.publishedAt ? "published" : "error" }),
              createMessage(project.id, "assistant", message, { error: true, ...(continuation ? { continuation } : {}) }),
            ]);
            emit({ type: "error", message });
          })
          .finally(() => {
            releaseLocalLock?.();
            if (heartbeat) {
              clearInterval(heartbeat);
              heartbeat = null;
            }
            if (!streamOpen) return;
            streamOpen = false;
            try {
              controller.close();
            } catch {
              // The browser may have disconnected while the sandbox kept building.
            }
          });
      },
      cancel() {
        streamOpen = false;
        if (heartbeat) {
          clearInterval(heartbeat);
          heartbeat = null;
        }
      },
    });

    return new Response(stream, {
      headers: {
        "Content-Type": "application/x-ndjson; charset=utf-8",
        "Cache-Control": "no-store, no-cache, no-transform",
        "X-Accel-Buffering": "no",
      },
    });
  } catch (error) {
    return errorResponse(error);
  } finally {
    if (!localStreamStarted) releaseLocalLock?.();
  }
}

/** Reconnects a browser to an existing durable run from its last persisted event cursor. */
export async function GET(request: Request, context: Context) {
  try {
    if (!isTemporalEnabled()) {
      return Response.json({ error: "Durable build reconnects are not enabled." }, { status: 404 });
    }
    const viewer = await requireViewer();
    const { projectId } = await context.params;
    const runId = z.string().uuid().parse(new URL(request.url).searchParams.get("runId"));
    const run = await getAgentRun(runId, viewer.id);
    if (!run || run.projectId !== projectId) return notFound();
    return durableAgentStream(request, run.id);
  } catch (error) {
    return errorResponse(error);
  }
}

/** Requests cancellation in both Cognix's control plane and Temporal. */
export async function DELETE(request: Request, context: Context) {
  try {
    if (!isTemporalEnabled()) {
      return Response.json({ error: "Durable build cancellation is not enabled." }, { status: 404 });
    }
    const viewer = await requireViewer();
    const { projectId } = await context.params;
    const runId = z.string().uuid().parse(new URL(request.url).searchParams.get("runId"));
    const run = await getAgentRun(runId, viewer.id);
    if (!run || run.projectId !== projectId) return notFound();
    if (TERMINAL_RUN_STATUSES.has(run.status)) return Response.json({ ok: true, status: run.status });

    const requested = await requestAgentRunCancellation(run.id, viewer.id);
    if (!requested) return Response.json({ error: "This build can no longer be cancelled." }, { status: 409 });
    await cancelAgentRunWorkflow(run.temporalWorkflowId);
    return Response.json({ ok: true, status: "cancel_requested" });
  } catch (error) {
    return errorResponse(error);
  }
}
