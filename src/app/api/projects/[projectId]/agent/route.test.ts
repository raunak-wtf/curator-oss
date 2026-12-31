import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createAgentRun, createMessage, getActiveAgentRunForProject, getAgentRun, getLatestAgentRunEvent,
  getProject, listAgentRunEvents, refundReservedCredits, releaseRunHold, reserveUserAgentCredits,
  updateAgentRun,
} from "@/lib/store";
import { startAgentRunWorkflow } from "@/lib/temporal/client";
import { isTemporalEnabled } from "@/lib/temporal/config";
import type { AgentEvent, AgentRun, AgentRunEvent } from "@/lib/types";
import { GET, POST } from "./route";

vi.mock("@/lib/auth0", () => ({ requireViewer: async () => ({ id: "owner" }) }));
vi.mock("@/lib/ai/runner", () => ({}));
vi.mock("@/lib/temporal/client", () => ({ startAgentRunWorkflow: vi.fn() }));
vi.mock("@/lib/temporal/config", () => ({ isTemporalEnabled: vi.fn(() => true) }));
vi.mock("@/lib/store", () => ({
  getAgentRun: vi.fn(), getLatestAgentRunEvent: vi.fn(), listAgentRunEvents: vi.fn(),
  isDatabaseConfigured: true, getProject: vi.fn(), getActiveAgentRunForProject: vi.fn(),
  getSkillsByNames: async () => [], createMessage: vi.fn(), createAgentRun: vi.fn(),
  refundReservedCredits: vi.fn(), reserveUserAgentCredits: vi.fn(), releaseRunHold: vi.fn(), updateAgentRun: vi.fn(),
}));

const runId = "5f756c71-15a7-489a-b4bc-6d211648ec93";
const projectId = "project";
const run = { id: runId, projectId, status: "running" } as AgentRun;
const stored = (id: number, event: AgentEvent): AgentRunEvent => ({
  id, runId, event, createdAt: "2026-01-01T00:00:00Z",
});
const done = stored(205, { type: "done", messageId: "result", incompleteBuild: true });
const reconnect = (after = 0, signal?: AbortSignal) => GET(
  new Request(`https://example.com/api/projects/${projectId}/agent?runId=${runId}&after=${after}`, { signal }),
  { params: Promise.resolve({ projectId }) },
);
const read = async (response: Response) =>
  (await response.text()).split("\n").filter(Boolean).map(line => JSON.parse(line));

const submit = () => POST(
  new Request("https://example.com/api/projects/project/agent", { method: "POST", body: JSON.stringify({ prompt: "Build it" }) }),
  { params: Promise.resolve({ projectId }) },
);

describe("run admission", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(getProject).mockResolvedValue({ id: projectId, mode: "build" } as NonNullable<Awaited<ReturnType<typeof getProject>>>);
    vi.mocked(getActiveAgentRunForProject).mockResolvedValue(null);
    vi.mocked(reserveUserAgentCredits).mockResolvedValue({ allowed: true, reservedHundredths: 50 } as Awaited<ReturnType<typeof reserveUserAgentCredits>>);
  });

  it("returns the winning run ID and refunds only the losing reservation when the unique index rejects a prompt", async () => {
    vi.mocked(getActiveAgentRunForProject).mockResolvedValueOnce(null).mockResolvedValueOnce(run);
    vi.mocked(createAgentRun).mockRejectedValueOnce(new Error("duplicate key"));
    const response = await submit();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ runId });
    expect(createAgentRun).toHaveBeenCalledWith(expect.objectContaining({
      userMessage: { content: "Build it", metadata: expect.any(Object) },
    }));
    expect(createMessage).not.toHaveBeenCalled();
    expect(startAgentRunWorkflow).not.toHaveBeenCalled();
    expect(refundReservedCredits).toHaveBeenCalledExactlyOnceWith("owner", 50);
    expect(releaseRunHold).not.toHaveBeenCalled();
  });

  it("checks for an existing build before reserving credits", async () => {
    vi.mocked(getActiveAgentRunForProject).mockResolvedValueOnce(run);
    const response = await submit();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ runId });
    expect(reserveUserAgentCredits).not.toHaveBeenCalled();
  });

  it("does not release a claimed run's hold after a lost Temporal start acknowledgment", async () => {
    vi.mocked(createAgentRun).mockResolvedValueOnce(run);
    vi.mocked(startAgentRunWorkflow).mockRejectedValueOnce(new Error("connection closed"));
    vi.mocked(updateAgentRun).mockResolvedValueOnce(null);
    vi.mocked(listAgentRunEvents).mockResolvedValueOnce([done]);
    const response = await submit();
    expect(response.status).toBe(200);
    expect((await read(response))[0].type).toBe("done");
    expect(updateAgentRun).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ status: "failed" }), 0);
    expect(refundReservedCredits).not.toHaveBeenCalled();
    expect(releaseRunHold).not.toHaveBeenCalled();
  });

  it("releases a failed startup by run ID and persists an actionable result without raw provider details", async () => {
    vi.mocked(createAgentRun).mockResolvedValueOnce(run);
    vi.mocked(startAgentRunWorkflow).mockRejectedValueOnce(new Error("private workflow context"));
    vi.mocked(updateAgentRun).mockResolvedValueOnce({ ...run, status: "failed" });
    const response = await submit();
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain("private workflow context");
    expect(createMessage).toHaveBeenCalledWith(projectId, "assistant", expect.stringMatching(/retry/i), expect.objectContaining({ error: true }));
    expect(releaseRunHold).toHaveBeenCalledExactlyOnceWith(run);
    expect(refundReservedCredits).not.toHaveBeenCalled();
  });

  it("locks local runs before billing and releases the lock on rejected reservations", async () => {
    vi.mocked(isTemporalEnabled).mockReturnValue(false);
    vi.mocked(reserveUserAgentCredits).mockResolvedValue({ allowed: false, reason: "credits_exhausted" } as Awaited<ReturnType<typeof reserveUserAgentCredits>>);
    const responses = await Promise.all([submit(), submit()]);
    expect(responses.map(response => response.status).sort()).toEqual([402, 409]);
    expect(reserveUserAgentCredits).toHaveBeenCalledTimes(1);
    expect((await submit()).status).toBe(402);
  });
});

describe("durable run reconnect", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(getAgentRun).mockResolvedValue(run);
    vi.mocked(listAgentRunEvents).mockResolvedValue([]);
    vi.mocked(getLatestAgentRunEvent).mockResolvedValue(null);
  });

  it("drains the terminal batch even if the worker finishes between event and status reads", async () => {
    vi.mocked(getAgentRun).mockResolvedValueOnce(run).mockResolvedValue({ ...run, status: "completed" });
    vi.mocked(listAgentRunEvents)
      .mockResolvedValueOnce([stored(4, { type: "token", value: "first" })])
      .mockResolvedValueOnce(Array.from({ length: 200 }, (_, i) => stored(i + 5, { type: "token", value: "x" })))
      .mockResolvedValueOnce([done]);
    const response = await reconnect(3);
    expect(response.headers.get("X-Cognix-Agent-Run-Id")).toBe(runId);
    const events = await read(response);
    expect(events).toHaveLength(202);
    expect(events.at(-1)).toEqual({ ...done.event, eventId: 205, runId });
    expect(vi.mocked(listAgentRunEvents).mock.calls.map(call => call[1])).toEqual([3, 4, 204]);
    expect(getAgentRun).toHaveBeenCalledWith(runId, "owner");
  });

  it("closes immediately after a terminal event, even while the run row is still active", async () => {
    vi.mocked(listAgentRunEvents).mockResolvedValueOnce([done]);
    expect(await read(await reconnect(204))).toEqual([{ ...done.event, eventId: 205, runId }]);
    expect(getAgentRun).toHaveBeenCalledTimes(1);
  });

  it("does not replay an acknowledged result", async () => {
    vi.mocked(getAgentRun).mockResolvedValue({ ...run, status: "completed" });
    vi.mocked(getLatestAgentRunEvent).mockResolvedValue(done);
    expect(await read(await reconnect(done.id))).toEqual([]);
  });

  it.each(["failed", "cancelled", "completed"] as const)("never invents success for a %s run without a result", async status => {
    vi.mocked(getAgentRun).mockResolvedValue({ ...run, status });
    expect(await read(await reconnect())).toEqual([{ type: "error", message: expect.any(String), runId }]);
  });

  it("makes transient poll failures reconnectable without sending raw store errors", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      vi.mocked(listAgentRunEvents).mockRejectedValueOnce(new Error("private database connection details"));
      expect(await read(await reconnect(2))).toEqual([]);
      expect(warn).toHaveBeenCalledWith("agent.stream_read_interrupted", { runId, afterId: 2 });
    } finally {
      warn.mockRestore();
    }
  });

  it("denies access across projects before polling", async () => {
    vi.mocked(getAgentRun).mockResolvedValue({ ...run, projectId: "other" });
    expect((await reconnect()).status).toBe(404);
    expect(listAgentRunEvents).not.toHaveBeenCalled();
  });

  it("skips the poll when a tab already closed", async () => {
    expect(await read(await reconnect(0, AbortSignal.abort()))).toEqual([]);
    expect(listAgentRunEvents).not.toHaveBeenCalled();
  });
});
