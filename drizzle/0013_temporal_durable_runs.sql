CREATE TABLE IF NOT EXISTS "agent_runs" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "project_id" uuid NOT NULL REFERENCES "projects"("id") ON DELETE CASCADE,
  "owner_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "user_message_id" uuid REFERENCES "messages"("id") ON DELETE SET NULL,
  "temporal_workflow_id" text NOT NULL,
  "temporal_run_id" text,
  "status" text DEFAULT 'queued' NOT NULL,
  "mode" text DEFAULT 'build' NOT NULL,
  "input" jsonb NOT NULL,
  "reserved_credits_hundredths" integer DEFAULT 0 NOT NULL,
  "attempt" integer DEFAULT 0 NOT NULL,
  "error" text,
  "started_at" timestamp with time zone,
  "completed_at" timestamp with time zone,
  "cancel_requested_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS "agent_runs_temporal_workflow_unique"
  ON "agent_runs" ("temporal_workflow_id");
CREATE UNIQUE INDEX IF NOT EXISTS "agent_runs_one_active_project_unique"
  ON "agent_runs" ("project_id")
  WHERE "status" IN ('queued', 'running', 'waiting_for_approval', 'cancel_requested');
CREATE INDEX IF NOT EXISTS "agent_runs_project_status_idx"
  ON "agent_runs" ("project_id", "status");
CREATE INDEX IF NOT EXISTS "agent_runs_owner_created_idx"
  ON "agent_runs" ("owner_id", "created_at");

CREATE TABLE IF NOT EXISTS "agent_run_events" (
  "id" serial PRIMARY KEY NOT NULL,
  "run_id" uuid NOT NULL REFERENCES "agent_runs"("id") ON DELETE CASCADE,
  "event" jsonb NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE INDEX IF NOT EXISTS "agent_run_events_run_id_id_idx"
  ON "agent_run_events" ("run_id", "id");
