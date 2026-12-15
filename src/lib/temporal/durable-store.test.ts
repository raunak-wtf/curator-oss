import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ db: null, isDatabaseConfigured: false }));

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
  getLatestAgentRunEvent,
  listAgentRunEvents,
  listUserCreditUsage,
  recordCreditUsage,
  releaseRunHold,
  requestAgentRunCancellation,
  updateAgentRun,
} = await import("@/lib/store");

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

  it("marks active runs for cancellation", async () => {
    const project = await createProject(viewer, "Build a chat app");
    const run = await createAgentRun({
      projectId: project.id,
      ownerId: viewer.id,
      userMessageId: null,
      temporalWorkflowId: `cognix-agent-${crypto.randomUUID()}`,
      mode: "build",
      input: { attachmentIds: [], visualSelections: [], skillNames: [], approvalMode: "auto", chatMode: "build" },
      reservedCreditsHundredths: 50,
    });
    await expect(requestAgentRunCancellation(run.id, viewer.id)).resolves.toMatchObject({
      status: "cancel_requested",
    });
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
