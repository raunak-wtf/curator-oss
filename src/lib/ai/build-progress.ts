export function canSalvageBuild(status: number | null, timedBuild: boolean, changed: number) {
  return timedBuild && changed > 0 && status !== null && (status === 429 || (status >= 500 && status < 600));
}

/** One bounded repair window. Persist its use so worker restarts never reset it. */
export function repairTurns(used: boolean, elapsed: number, progress: number, stop: number) {
  return !used && progress > 0 && elapsed - progress <= 60_000 && stop - elapsed >= 15_000 ? 4 : 0;
}

/** Once per run, build unbuilt changes at the turn or time cap and share the repair window. */
export function capRecovery(input: {
  used: boolean; changed: boolean; built: boolean; buildStale: boolean;
  repairUsed: boolean; elapsedMs: number; progressMs: number; stopMs: number;
}) {
  if (input.used || !input.changed || input.built) return null;
  const modelTurns = repairTurns(input.repairUsed, input.elapsedMs, input.progressMs, input.stopMs);
  return input.buildStale || modelTurns ? { runBuild: input.buildStale, modelTurns } : null;
}

/** The last root build no longer proves the files: none ran, files changed, or a later command could change them. */
export function capBuildStale(input: { attemptedRootBuild: boolean; dirtyAfterBuild: boolean; commandAfterBuild: boolean }) {
  return !input.attemptedRootBuild || input.dirtyAfterBuild || input.commandAfterBuild;
}

/**
 * Whether a run that stops without tool calls is complete. A run with nothing to verify is complete,
 * except a clone run, which must write the reconstruction. A Continue run inherits the previous run's
 * unverified files, so it always needs verification.
 */
export function stoppedRunComplete(input: {
  security: boolean; planMode: boolean; cloneRun: boolean; changed: boolean; continued: boolean; verification: string | null;
}) {
  if (input.security || input.planMode) return true;
  if (!input.changed && !input.continued) return !input.cloneRun;
  return input.verification === null;
}

/** Clone runs get at least 24 turns and 480 s, because REA-Web reconstruction reads large references. */
export function cloneBudget<T extends { turns: number }>(base: T): T & { category: "frontend_new"; ms: number } {
  return { ...base, category: "frontend_new", turns: Math.max(base.turns, 24), ms: 480_000 };
}

export function verificationFailure(built: boolean, runtime: boolean, browser: string) {
  if (!built) return "The production build has not passed.";
  if (!runtime) return "Live route or server checks have not passed.";
  if (browser === "issues") return "The browser found problems with the rendered preview.";
  if (browser !== "clean") return "The browser could not verify the rendered homepage.";
  return null;
}

/** Bounded extensions are earned only by recent changes or successful builds. */
export function buildDeadline(baseMs: number, progressMs: number, passed: boolean) {
  if (progressMs <= 0) return baseMs;
  const grace = passed ? 60_000 : 90_000;
  return Math.min(baseMs + 120_000, Math.max(baseMs, progressMs + grace));
}

/** Leave a bounded repair window once the blank starter has real source. */
export function starterBuildWindow(remainingMs: number) {
  const reserve = Math.min(90_000, Math.floor(remainingMs / 2));
  return { modelMs: remainingMs - reserve, reserve };
}

export function streamPolicy(model: string, remainingMs: number) {
  const slowStart = model.toLowerCase() === "olympus/apex";
  return {
    firstChunkTimeoutMs: slowStart ? 70_000 : 35_000,
    // Apex can send the role header well before the first tool delta.
    // Keep the same absolute turn and run deadlines.
    ...(slowStart ? { chunkStallTimeoutMs: 50_000 } : {}),
    maxAttempts: remainingMs < 40_000 ? 1 : slowStart ? 2 : 3,
    minimumRetryWindowMs: 15_000,
  };
}

/** Shrink subsequent batches after a provider cutoff, including clean JSON boundaries. */
export function outputLimitAdvice(argumentChars: number) {
  const target = Math.max(1200, Math.min(6000, Math.floor(argumentChars * 0.65 / 100) * 100));
  return `The provider cut off this response. Keep the next batch under about ${target} characters total. Keep successful writes, retry only missing work. Write one small runnable page or component at a time if needed. Split large files into imported components. Send the final build separately if it won't fit.`;
}

export function unsupportedStreamOptions(model: string, error: unknown) {
  if (!(error instanceof Error)) return false;
  const status = "status" in error ? error.status : undefined;
  if (status !== undefined && status !== 400 && status !== 422) return false;
  if (/stream_options|include_usage|unknown field|extra_forbidden|unrecognized/i.test(error.message)) return true;
  // The Apex gateway may return a generic unsupported-field message in Chinese.
  return model === "olympus/apex" && status === 400 && /不支持的字段/.test(error.message);
}

// Never suppress compound shell commands, scripts with flags, or background requests.
export function reusableBuild(command: string, background: boolean) {
  return !background && /^(?:npm run|pnpm(?: run)?|yarn(?: run)?|bun run) build$/.test(command.trim())
    ? command.trim() : null;
}

export function isInspection(name: string) {
  return ["read_file", "read_files", "find_files", "list_files", "search_files",
    "read_design_guide", "read_cloud_guide", "inspect_preview", "read_preview_console",
    "list_processes", "get_process_logs", "get_preview_url"].includes(name);
}

export function inspectionAdvice(buildPassed: boolean, previewReady: boolean, verified: boolean) {
  if (!buildPassed) return "Stop repeat inspections. Implement the missing change or run the production build. If blocked, explain the blocker.";
  if (!previewReady) return "Build passed. Check get_preview_url now. Rebuild only if the source changes.";
  if (!verified) return "Build and preview are ready. Check the changed routes with inspect_preview. Report any unavailable checks.";
  return "Build, runtime and browser checks passed. Summarize completed work now unless a specific user requirement remains unmet.";
}
