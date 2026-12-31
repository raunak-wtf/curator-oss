import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";

const pg = new PGlite();
vi.doMock("../db", async () => ({
  ...await vi.importActual<typeof import("../db")>("../db"),
  db: drizzle(pg),
}));
const { IDEMPOTENT_SCHEMA_PATCHES } = await import("../db");
const store = await import("../store");

beforeAll(async () => {
  await pg.exec(`
    CREATE TABLE users (id text primary key);
    CREATE TABLE projects (id uuid primary key);
    CREATE TABLE messages (
      id uuid primary key, project_id uuid references projects(id), role text, content text,
      metadata jsonb, created_at timestamptz default now()
    );
    INSERT INTO users VALUES ('owner');
  `);
  await pg.exec(readFileSync("drizzle/0013_temporal_durable_runs.sql", "utf8"));
  for (const statement of IDEMPOTENT_SCHEMA_PATCHES) {
    if (/^CREATE TABLE IF NOT EXISTS "(user_subscriptions|credit_usage_events|agent_checkpoints|pending_credit_settlements)"/.test(statement)) {
      await pg.exec(statement);
    }
  }
  await pg.exec(readFileSync("drizzle/0014_run_recovery.sql", "utf8"));
  await pg.exec("INSERT INTO user_subscriptions(user_id, credits_balance_hundredths) VALUES ('owner', 500)");
}, 30000);
afterAll(async () => { await pg.close(); });

it("rolls back a failed posting, reconciles it and ignores duplicate delivery", async () => {
  const entry = {
    idempotencyKey: crypto.randomUUID(), userId: "owner", projectId: null, messageId: null,
    mode: "build" as const, complexityTier: "standard" as const, promptTokens: 10, completionTokens: 2,
    totalTokens: 12, turns: 1, toolCalls: 1, filesChanged: 1, commandsRun: 0, cloudActions: 0,
    durationMs: 400, creditsHundredths: 75, reservedHundredths: 50, description: "Test run",
  };
  await pg.exec("ALTER TABLE user_subscriptions ADD CONSTRAINT simulate_failure CHECK (lifetime_credits_used_hundredths = 0)");
  await expect(store.recordCreditUsage(entry)).rejects.toThrow();
  expect((await pg.query("SELECT id FROM pending_credit_settlements")).rows).toHaveLength(1);
  expect((await pg.query("SELECT id FROM credit_usage_events")).rows).toHaveLength(0);
  await pg.exec("ALTER TABLE user_subscriptions DROP CONSTRAINT simulate_failure");
  await store.reconcilePendingSettlements();
  expect((await pg.query("SELECT id FROM pending_credit_settlements")).rows).toHaveLength(0);
  const replay = await store.recordCreditUsage({ ...entry, creditsHundredths: 200 });
  expect(replay.creditsHundredths).toBe(75);
  expect((await pg.query("SELECT credits_balance_hundredths, lifetime_credits_used_hundredths FROM user_subscriptions")).rows)
    .toEqual([{ credits_balance_hundredths: 475, lifetime_credits_used_hundredths: 75 }]);
});

it("fences stale and cancelled checkpoint writes in PostgreSQL", async () => {
  const id = crypto.randomUUID();
  const projectId = crypto.randomUUID();
  await pg.query("INSERT INTO projects VALUES ($1)", [projectId]);
  await pg.query(`INSERT INTO agent_runs (id, project_id, owner_id, temporal_workflow_id, mode, input, attempt, status)
    VALUES ($1, $2, 'owner', 'stale-checkpoint', 'build', '{}', 2, 'running')`, [id, projectId]);
  await store.saveAgentCheckpoint(id, 2, "ready", "encrypted");
  await expect(store.saveAgentCheckpoint(id, 1, "executing", null)).rejects.toThrow(/superseded/);
  expect(await store.readAgentCheckpoint(id)).toMatchObject({ phase: "ready", payload: "encrypted" });
  await store.saveAgentCheckpoint(id, 2, "executing", null);
  await pg.query("UPDATE agent_runs SET status = 'cancel_requested' WHERE id = $1", [id]);
  await expect(store.saveAgentCheckpoint(id, 2, "ready", "late")).rejects.toThrow(/cancelled/);
  await store.clearAgentCheckpoint(id);
  expect(await store.readAgentCheckpoint(id)).toBeNull();
});

it("commits only the winning prompt when two PostgreSQL submissions race", async () => {
  const projectId = crypto.randomUUID();
  await pg.query("INSERT INTO projects VALUES ($1)", [projectId]);
  const submit = (content: string) => store.createAgentRun({
    projectId, ownerId: "owner", temporalWorkflowId: crypto.randomUUID(), mode: "build",
    input: { attachmentIds: [], visualSelections: [], skillNames: [], approvalMode: "auto", chatMode: "build" },
    userMessage: { content, metadata: { source: "test" } }, reservedCreditsHundredths: 50,
  });
  const results = await Promise.allSettled([submit("First prompt"), submit("Second prompt")]);
  expect(results.filter(result => result.status === "rejected")).toHaveLength(1);
  const active = await store.getActiveAgentRunForProject(projectId, "owner");
  expect(active?.userMessageId).toBeTruthy();
  expect(await store.listMessages(projectId)).toMatchObject([
    { id: active!.userMessageId, role: "user", content: expect.stringMatching(/prompt$/), metadata: { source: "test" } },
  ]);
  await store.updateAgentRun(active!.id, { status: "completed" });
  await submit("Next prompt");
  expect(await store.listMessages(projectId)).toHaveLength(2);
});
