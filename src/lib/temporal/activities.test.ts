import { sealTurn, openTurn, type TurnCheckpoint } from "./run-checkpoint";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { executeAgentRunActivity } from "./activities";
import { runAgent } from "@/lib/ai/runner";
import { readAgentCheckpoint, getAgentRun, getLatestAgentRunEvent, updateAgentRun, appendAgentRunEvent, createMessage } from "@/lib/store";
import type { AgentRun, AgentRunEvent } from "@/lib/types";

const context = vi.hoisted(() => ({ cancellationSignal: new AbortController().signal, log: { info: vi.fn() } }));
vi.mock("@temporalio/activity", () => ({ heartbeat: vi.fn(), Context: { current: () => context } }));
vi.mock("@/lib/ai/runner", () => ({ runAgent: vi.fn() }));
vi.mock("@/lib/daytona", () => ({}));
vi.mock("@/lib/dns", () => ({}));
vi.mock("@/lib/store", () => ({
  readAgentCheckpoint: vi.fn(), clearAgentCheckpoint: async () => {}, createMessage: vi.fn(),
  listMessages: async () => [], getSkillsByNames: async () => [],
  getMessage: async () => ({ id: "message", role: "user", content: "Build" }),
  getAgentRun: vi.fn(), getLatestAgentRunEvent: vi.fn(), updateAgentRun: vi.fn(),
  appendAgentRunEvent: vi.fn(), getProject: async () => ({ id: "p" }), updateProject: vi.fn(),
}));

describe("Temporal redelivery", () => {
  beforeEach(() => vi.resetAllMocks());
  it.each([
    ["running", "done", "completed"],
    ["running", "error", "failed"],
    ["cancel_requested", "error", "cancelled"],
    ["cancel_requested", "status", "cancelled"],
    ["cancel_requested", "done", "completed"],
  ])("recovers %s with last event %s as %s", async (status, type, expected) => {
    vi.mocked(getAgentRun).mockResolvedValue({ status, id: "run" } as AgentRun);
    vi.mocked(getLatestAgentRunEvent).mockResolvedValue({ event: { type, message: "failed" } } as AgentRunEvent);
    const result = executeAgentRunActivity({ runId: "run" });
    if (expected === "failed") await expect(result).rejects.toMatchObject({ nonRetryable: true });
    else await result;
    expect(updateAgentRun).toHaveBeenCalledWith("run", expect.objectContaining({ status: expected }));
    expect(appendAgentRunEvent).toHaveBeenCalledTimes(type === "status" ? 1 : 0);
    expect(runAgent).not.toHaveBeenCalled();
  });
  it("never restarts a recorded failure", async () => {
    vi.mocked(getAgentRun).mockResolvedValue({ status: "failed", id: "run" } as AgentRun);
    await expect(executeAgentRunActivity({ runId: "run" })).rejects.toMatchObject({ nonRetryable: true });
    expect(runAgent).not.toHaveBeenCalled();
  });
});

describe("interrupted worker", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    const run = { id: "run", projectId: "p", status: "running", attempt: 1, userMessageId: "message",
      input: { attachmentIds: [], skillNames: [] } } as unknown as AgentRun;
    vi.mocked(getAgentRun).mockResolvedValueOnce(run).mockResolvedValue({ ...run, attempt: 2 });
    vi.mocked(updateAgentRun).mockResolvedValue({ ...run, attempt: 2 });
  });

  it("restores an encrypted turn on redelivery and binds it to the original run", async () => {
    vi.stubEnv("COGNIX_SECRETS_KEY", Buffer.alloc(32, 5).toString("base64"));
    try {
      const state = { sandboxId: "box", nextTurn: 3, changedPaths: ["private.ts"],
        builtRevision: "a".repeat(64), cloneReviews: 2, cloneError: 4.5, requiredRoutes: ["/", "/about"],
        totalPromptTokens: 700, messages: [{ role: "tool", tool_call_id: "t", content: "saved result" }] } as unknown as TurnCheckpoint;
      const record = { phase: "ready", attempt: 1, payload: sealTurn("run", state) };
      expect(record.payload).not.toContain("saved result");
      expect(() => openTurn("other", record)).toThrow(/Invalid/);
      vi.mocked(readAgentCheckpoint).mockResolvedValue(record);
      await executeAgentRunActivity({ runId: "run" });
      expect(runAgent).toHaveBeenCalledWith(expect.objectContaining({ resume: state }));
      expect(updateAgentRun).toHaveBeenCalledWith("run", expect.objectContaining({ attempt: 2 }), 1);
    } finally { vi.unstubAllEnvs(); }
  });

  it.each(["executing", "finalizing"])("stops before repeating an uncertain %s step", async phase => {
    vi.mocked(readAgentCheckpoint).mockResolvedValue({ phase, attempt: 1, payload: null });
    await expect(executeAgentRunActivity({ runId: "run" })).rejects.toMatchObject({ nonRetryable: true });
    expect(runAgent).not.toHaveBeenCalled();
    expect(updateAgentRun).toHaveBeenCalledWith("run", expect.objectContaining({ status: "failed" }));
  });

  it("does not run when another worker won the claim", async () => {
    vi.mocked(updateAgentRun).mockResolvedValueOnce(null);
    await expect(executeAgentRunActivity({ runId: "run" })).rejects.toThrow(/ownership/);
    expect(runAgent).not.toHaveBeenCalled();
  });
});

describe("failed run message", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    const run = { id: "run", projectId: "p", status: "queued", attempt: 0, userMessageId: "message",
      input: { attachmentIds: [], skillNames: [] } } as unknown as AgentRun;
    vi.mocked(getAgentRun).mockResolvedValueOnce(run).mockResolvedValue({ ...run, attempt: 1 });
    vi.mocked(updateAgentRun).mockResolvedValue({ ...run, attempt: 1 });
  });

  it("stops at the next agent event when Temporal delivers cancellation", async () => {
    const controller = new AbortController();
    context.cancellationSignal = controller.signal;
    vi.mocked(runAgent).mockImplementationOnce(async ({ emit }) => {
      controller.abort(new Error("CANCELLED"));
      await emit({ type: "status", label: "Writing another file" });
      throw new Error("Unexpected work after cancellation");
    });
    try {
      await expect(executeAgentRunActivity({ runId: "run" })).rejects.toThrow("CANCELLED");
      expect(appendAgentRunEvent).toHaveBeenCalledExactlyOnceWith("run", {
        type: "error", message: expect.stringMatching(/cancelled/i),
      });
      expect(updateAgentRun).toHaveBeenCalledWith("run", expect.objectContaining({ status: "cancelled" }));
    } finally {
      context.cancellationSignal = new AbortController().signal;
    }
  });

  it("allows redelivery if writing the terminal status fails", async () => {
    vi.mocked(runAgent).mockRejectedValue(new Error("boom"));
    vi.mocked(updateAgentRun).mockResolvedValueOnce({ attempt: 1 } as AgentRun)
      .mockRejectedValueOnce(new Error("temporary storage failure"));
    await expect(executeAgentRunActivity({ runId: "run" })).rejects.toThrow("temporary storage failure");
    expect(appendAgentRunEvent).toHaveBeenCalledTimes(1);
  });

  it("stores the validated continuation record from the thrown error", async () => {
    const continuation = { version: 1, originalPrompt: "Clone cognixai.in", category: "frontend_new",
      maxAgentTurns: 99, buildBudgetMs: 480_000, cloneTarget: "https://cognixai.in/", notes: "fetched the page" };
    vi.mocked(runAgent).mockRejectedValue(Object.assign(new Error("stream stalled"), { continuation }));
    await expect(executeAgentRunActivity({ runId: "run" })).rejects.toMatchObject({ nonRetryable: true });
    expect(createMessage).toHaveBeenCalledWith("p", "assistant", expect.any(String), {
      error: true, agentRunId: "run", continuation: { ...continuation, maxAgentTurns: 40 },
    });
  });

  it("stores no record when the error carries an invalid one", async () => {
    vi.mocked(runAgent).mockRejectedValue(Object.assign(new Error("boom"), { continuation: { version: 1 } }));
    await expect(executeAgentRunActivity({ runId: "run" })).rejects.toMatchObject({ nonRetryable: true });
    expect(createMessage).toHaveBeenCalledWith("p", "assistant", expect.any(String), { error: true, agentRunId: "run" });
  });
});
