import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ db: null, isDatabaseConfigured: false }));
vi.mock("@/lib/ai/runner", () => ({}));
vi.mock("@/lib/daytona", () => ({}));
vi.mock("@/lib/dns", () => ({}));

globalThis.__cognixMemoryStore = {
  repositoryCache: new Map(),
  projects: [],
  messages: [],
  files: [],
  attachments: [],
  domains: [],
  secrets: [],
  clouds: [],
  skills: [],
  githubConnections: [],
  repositories: [],
  analyticsEvents: [],
  agentRuns: [],
  agentRunEvents: [],
  nextAgentRunEventId: 1,
  creditUsageEvents: [],
  subscriptions: [],
};

const {
  appendAgentRunEvent,
  createAgentRun,
  createMessage,
  createProject,
  getActiveAgentRunForProject,
  getAgentRun,
  getLatestAgentRunEvent,
  listAgentRunEvents,
  listMessages,
  listUserCreditUsage,
  recordCreditUsage,
  releaseRunHold,
  requestAgentRunCancellation,
  updateAgentRun,
} = await import("@/lib/store");
const { finalizeAgentRunFailureActivity } = await import("./activities");

const memory = globalThis.__cognixMemoryStore!;
const viewer = { id: "temporal-owner", email: "temporal@example.com", emailVerified: true, name: "Owner" };

describe("durable agent run store", () => {
  beforeEach(() => {
    memory.projects.length = 0;
    memory.messages.length = 0;
    memory.agentRuns = [];
    memory.agentRunEvents = [];
    memory.nextAgentRunEventId = 1;
    memory.creditUsageEvents = [];
    memory.subscriptions = [];
  });

  it("tracks an active run and replays events after a cursor", async () => {
    const project = await createProject(viewer, "Build a durable notes app");
    const message = await createMessage(project.id, "user", "Build it");
    const run = await createAgentRun({
      projectId: project.id,
      ownerId: viewer.id,
      userMessageId: message.id,
      temporalWorkflowId: `cognix-agent-${crypto.randomUUID()}`,
      mode: "build",
      input: {
        attachmentIds: [],
        visualSelections: [],
        skillNames: [],
        approvalMode: "auto",
        chatMode: "build",
      },
      reservedCreditsHundredths: 50,
    });

    await expect(getActiveAgentRunForProject(project.id, viewer.id)).resolves.toMatchObject({ id: run.id });
    const first = await appendAgentRunEvent(run.id, { type: "status", label: "Starting" });
    const second = await appendAgentRunEvent(run.id, { type: "token", value: "Hello" });
    await expect(listAgentRunEvents(run.id, first.id)).resolves.toEqual([second]);
    await expect(getLatestAgentRunEvent(run.id)).resolves.toEqual(second);

    await updateAgentRun(run.id, { status: "completed", completedAt: new Date().toISOString() });
    await expect(getActiveAgentRunForProject(project.id, viewer.id)).resolves.toBeNull();
  });

  async function queuedBuild() {
    const project = await createProject(viewer, "Build a chat app");
    return createAgentRun({
      projectId: project.id,
      ownerId: viewer.id,
      userMessageId: null,
      temporalWorkflowId: `cognix-agent-${crypto.randomUUID()}`,
      mode: "build",
      input: { attachmentIds: [], visualSelections: [], skillNames: [], approvalMode: "auto", chatMode: "build" },
      reservedCreditsHundredths: 50,
    });
  }

  it("marks active runs for cancellation", async () => {
    const run = await queuedBuild();
    await expect(requestAgentRunCancellation(run.id, viewer.id)).resolves.toMatchObject({
      status: "cancel_requested",
    });
  });

  it("keeps the winning prompt and no orphan messages when memory submissions race", async () => {
    const project = await createProject(viewer, "Build one chat");
    const submit = (content: string) => createAgentRun({
      projectId: project.id, ownerId: viewer.id, temporalWorkflowId: crypto.randomUUID(), mode: "build",
      input: { attachmentIds: [], visualSelections: [], skillNames: [], approvalMode: "auto", chatMode: "build" },
      userMessage: { content, metadata: { source: "test" } }, reservedCreditsHundredths: 50,
    });
    const results = await Promise.allSettled([submit("First"), submit("Second")]);
    expect(results.map(result => result.status)).toEqual(["fulfilled", "rejected"]);
    const active = await getActiveAgentRunForProject(project.id, viewer.id);
    expect(await listMessages(project.id)).toMatchObject([
      { id: active!.userMessageId, role: "user", content: "First", metadata: { source: "test" } },
    ]);
    await updateAgentRun(active!.id, { status: "completed" });
    await submit("Next");
    expect(await listMessages(project.id)).toHaveLength(2);
  });

  it.each(["queued", "running", "cancel_requested"] as const)(
    "closes a %s run after worker exhaustion exactly once and releases its reservation",
    async status => {
      const run = await queuedBuild();
      await updateAgentRun(run.id, { status, attempt: status === "running" ? 3 : 0 });
      const input = { runId: run.id, cancelled: false };
      const expected = status === "cancel_requested" ? "cancelled" : "failed";
      expect(await finalizeAgentRunFailureActivity(input)).toBe(expected);
      expect(await finalizeAgentRunFailureActivity(input)).toBe(expected);
      expect(await getAgentRun(run.id)).toMatchObject({ status: expected, completedAt: expect.any(String) });
      expect(await getActiveAgentRunForProject(run.projectId, viewer.id)).toBeNull();
      const events = await listAgentRunEvents(run.id);
      expect(events).toHaveLength(1);
      expect(events[0].event.type).toBe("error");
      expect(await listMessages(run.projectId)).toMatchObject([
        { role: "assistant", metadata: { error: true, agentRunId: run.id } },
      ]);
      expect(await listUserCreditUsage(viewer.id)).toMatchObject([{ id: run.id, creditsHundredths: 0 }]);
    },
  );

  it("honors a Temporal cancellation before the activity has started", async () => {
    const run = await queuedBuild();
    await finalizeAgentRunFailureActivity({ runId: run.id, cancelled: true });
    expect(await getAgentRun(run.id)).toMatchObject({ status: "cancelled", error: null });
    expect(await getLatestAgentRunEvent(run.id)).toMatchObject({ event: { message: expect.stringMatching(/cancelled/i) } });
  });

  it("keeps a committed result when cancellation races the final status write", async () => {
    const run = await queuedBuild();
    await appendAgentRunEvent(run.id, { type: "done", messageId: "result", incompleteBuild: true });
    await requestAgentRunCancellation(run.id, viewer.id);
    expect(await finalizeAgentRunFailureActivity({ runId: run.id, cancelled: true })).toBe("completed");
    expect(await listAgentRunEvents(run.id)).toHaveLength(1);
    expect(await listMessages(run.projectId)).toHaveLength(0);
    expect(await listUserCreditUsage(viewer.id)).toHaveLength(0);
  });

  it("does not duplicate a persisted failure or reverse a settled charge on redelivery", async () => {
    const run = await queuedBuild();
    await appendAgentRunEvent(run.id, { type: "error", message: "Retry this build." });
    await createMessage(run.projectId, "assistant", "Retry this build.", { error: true, agentRunId: run.id });
    await recordCreditUsage({
      idempotencyKey: run.id, userId: viewer.id, projectId: run.projectId, messageId: null, mode: "build",
      complexityTier: "standard", promptTokens: 20, completionTokens: 10, totalTokens: 30,
      turns: 1, toolCalls: 2, filesChanged: 0, commandsRun: 1, cloudActions: 0, durationMs: 1200,
      creditsHundredths: 15, reservedHundredths: 50, description: "Partial work",
    });
    await finalizeAgentRunFailureActivity({ runId: run.id, cancelled: false });
    expect(await listMessages(run.projectId)).toHaveLength(1);
    expect(await listAgentRunEvents(run.id)).toHaveLength(1);
    expect(await getAgentRun(run.id)).toMatchObject({ status: "failed", error: "Retry this build." });
    expect(await listUserCreditUsage(viewer.id)).toMatchObject([{ creditsHundredths: 15 }]);
  });

  it("releases a reservation only once on duplicate delivery", async () => {
    const project = await createProject(viewer, "Test refund");
    const run = { id: crypto.randomUUID(), ownerId: viewer.id, projectId: project.id,
      mode: "build" as const, reservedCreditsHundredths: 50 };
    const before = memory.subscriptions?.find(item => item.userId === viewer.id)?.creditsBalanceHundredths ?? 0;
    await releaseRunHold(run);
    await releaseRunHold(run);
    expect(memory.subscriptions?.find(item => item.userId === viewer.id)?.creditsBalanceHundredths).toBe(before + 50);
    expect(await listUserCreditUsage(viewer.id)).toHaveLength(1);
  });

  it.each([0, 75])("settles replayed credit usage of %i only once", async (charge) => {
    await createProject(viewer, "Checkpoint billing");
    const balance = () => memory.subscriptions?.find(item => item.userId === viewer.id)?.creditsBalanceHundredths ?? 0;
    const before = balance();
    const idempotencyKey = crypto.randomUUID();
    const usage = {
      idempotencyKey,
      userId: viewer.id,
      projectId: null,
      messageId: null,
      mode: "build" as const,
      complexityTier: "standard" as const,
      promptTokens: 100,
      completionTokens: 50,
      totalTokens: 150,
      turns: 2,
      toolCalls: 3,
      filesChanged: 2,
      commandsRun: 1,
      cloudActions: 0,
      durationMs: 1_000,
      creditsHundredths: charge,
      reservedHundredths: 50,
      description: "Durable build",
    };
    await recordCreditUsage(usage);
    await recordCreditUsage(usage);
    if (!charge) expect(balance()).toBe(before + usage.reservedHundredths);
    await expect(listUserCreditUsage(viewer.id)).resolves.toHaveLength(1);
  });
});
