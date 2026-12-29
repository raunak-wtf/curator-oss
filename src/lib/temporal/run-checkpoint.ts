import type { AccumulatedToolCall } from "../ai/model-stream";
import { gzipSync, gunzipSync } from "node:zlib";
import type { ChatCompletionContentPart, ChatCompletionMessageParam } from "openai/resources/chat/completions";
import type { AgentRunActivity, FileChangeSnapshot, TerminalCommand } from "../types";
import type { TerminalCommandStats } from "../ai/terminal-log";
import { decryptSecret, encryptSecret } from "../secrets-crypto";

export type TurnCheckpoint = {
  sandboxId: string;
  nextTurn: number;
  pendingCalls?: AccumulatedToolCall[];
  elapsedMs: number;
  progressMs?: number;
  repairUsed?: boolean;
  capRecoveryUsed?: boolean;
  compilerIssue?: string;
  compilerDeadlineMs?: number;
  compilerRebuildUsed?: boolean;
  compilerDirty?: boolean;
  contractState?: { writes: number; probes: number; definitions: string; errors: string };
  earlyPreviewAttempts?: number;
  /** Credited wait for provider pacing and 429/5xx backoff, added back to the timed build budget. */
  providerWaitMs?: number;
  managedStarter?: boolean;
  cloneReviews?: number;
  cloneError?: number;
  cloneBehaviorErrors?: number;
  builtRevision?: string;
  cloneTarget?: string | null;
  /** clone_website screenshots that must follow the pending calls' results when the turn resumes. */
  cloneEvidence?: ChatCompletionContentPart[];
  missingImports?: string[];
  requiredRoutes?: string[];
  maxAgentTurns: number;
  messages: ChatCompletionMessageParam[];
  changedPaths: string[];
  fileChanges: FileChangeSnapshot[];
  usedTools: string[];
  activitySequence: number;
  activity: AgentRunActivity[];
  commands: TerminalCommand[];
  stats: TerminalCommandStats;
  totalPromptTokens: number;
  totalCachedPromptTokens: number;
  totalCompletionTokens: number;
  modelTurnsExecuted: number;
  completionNudges: number;
  unresolvedErrors: string[];
};

export type RecoveryPhase = "ready" | "executing" | "finalizing";
export type RecoveryRecord = { phase: string; payload: string | null; attempt: number };
const maxBytes = 32 * 1024 * 1024;

export function sealTurn(runId: string, state: TurnCheckpoint) {
  const data = JSON.stringify({ version: 1, runId, state });
  if (Buffer.byteLength(data) > maxBytes) return null;
  return JSON.stringify(encryptSecret(gzipSync(data, { level: 1 }).toString("base64")));
}

export function openTurn(runId: string, record: RecoveryRecord): TurnCheckpoint {
  if (record.phase !== "ready" || !record.payload) {
    throw new Error("The worker stopped during an unconfirmed operation. Review the latest files and activity before continuing.");
  }
  const compressed = decryptSecret(JSON.parse(record.payload));
  const envelope = JSON.parse(gunzipSync(Buffer.from(compressed, "base64"), { maxOutputLength: maxBytes }).toString());
  if (envelope.version !== 1 || envelope.runId !== runId || !envelope.state?.sandboxId ||
    !Number.isSafeInteger(envelope.state.nextTurn) || envelope.state.nextTurn < 0) {
    throw new Error("Invalid build checkpoint. Review the workspace before continuing.");
  }
  return envelope.state;
}
