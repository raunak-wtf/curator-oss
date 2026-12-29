import type { AccumulatedToolCall } from "./model-stream";

const PARALLEL_READ_ONLY_TOOLS = new Set([
  "list_files",
  "find_files",
  "read_file",
  "read_files",
  "search_files",
  "read_design_guide",
  "read_cloud_guide",
  "list_processes",
  "get_process_logs",
  "inspect_preview",
  "read_preview_console",
  "web_search",
  "fetch_url",
  "security_map_attack_surface",
  "security_static_scan",
  "security_audit_dependencies",
  "security_scan_client",
  "security_trace_dataflow",
]);

export type ToolCallBatch = {
  mode: "parallel_read" | "parallel_write" | "serial";
  items: Array<{ index: number; call: AccumulatedToolCall }>;
};

function extractNormalizedPath(rawArgs: string): string | null {
  try {
    const parsed = JSON.parse(rawArgs) as { path?: unknown };
    if (typeof parsed?.path !== "string") return null;
    const normalized = parsed.path.trim().replaceAll("\\", "/").replace(/^\/+/, "");
    return normalized.length > 0 ? normalized : null;
  } catch {
    return null;
  }
}

/**
 * Partitions a model turn's tool calls into safe execution waves:
 * - Consecutive read-only calls run concurrently (up to `maxReadConcurrency`, default 6).
 * - Consecutive `write_file` calls targeting distinct paths run concurrently (up to `maxWriteConcurrency`, default 4).
 * - All other mutations (`run_command`, `edit_file`, `batch_edit_files`, `delete_file`, cloud tools, etc.)
 *   and truncated calls run strictly serially in order.
 *
 * Original indices are preserved on every item so callers always append `role: "tool"` messages
 * in the exact order emitted by the model.
 */
export function partitionToolCallBatches(
  calls: readonly AccumulatedToolCall[],
  options: { maxReadConcurrency?: number; maxWriteConcurrency?: number } = {},
): ToolCallBatch[] {
  const maxRead = Math.max(1, options.maxReadConcurrency ?? 6);
  const maxWrite = Math.max(1, options.maxWriteConcurrency ?? 4);
  const batches: ToolCallBatch[] = [];

  let i = 0;
  while (i < calls.length) {
    const call = calls[i];
    if (call.truncatedJson) {
      batches.push({ mode: "serial", items: [{ index: i, call }] });
      i += 1;
      continue;
    }

    if (PARALLEL_READ_ONLY_TOOLS.has(call.function.name)) {
      const items: Array<{ index: number; call: AccumulatedToolCall }> = [];
      while (
        i < calls.length
        && items.length < maxRead
        && !calls[i].truncatedJson
        && PARALLEL_READ_ONLY_TOOLS.has(calls[i].function.name)
      ) {
        items.push({ index: i, call: calls[i] });
        i += 1;
      }
      batches.push({ mode: items.length > 1 ? "parallel_read" : "serial", items });
      continue;
    }

    if (call.function.name === "write_file") {
      const items: Array<{ index: number; call: AccumulatedToolCall }> = [];
      const seenPaths = new Set<string>();
      while (
        i < calls.length
        && items.length < maxWrite
        && !calls[i].truncatedJson
        && calls[i].function.name === "write_file"
      ) {
        const targetPath = extractNormalizedPath(calls[i].function.arguments);
        if (!targetPath || seenPaths.has(targetPath)) {
          if (items.length === 0) {
            items.push({ index: i, call: calls[i] });
            i += 1;
          }
          break;
        }
        seenPaths.add(targetPath);
        items.push({ index: i, call: calls[i] });
        i += 1;
      }
      batches.push({ mode: items.length > 1 ? "parallel_write" : "serial", items });
      continue;
    }

    batches.push({ mode: "serial", items: [{ index: i, call }] });
    i += 1;
  }

  return batches;
}

/** Commit complete waves in request order. A dispatched write is never assumed safe to repeat. */
export async function executeToolWaves<T>(options: {
  calls: AccumulatedToolCall[];
  serial: boolean;
  dispatch: (call: AccumulatedToolCall) => Promise<T>;
  beforeEffect: () => Promise<void>;
  commit: (results: T[], pending: AccumulatedToolCall[]) => Promise<void>;
}) {
  const batches = options.serial
    ? options.calls.map((call, index) => ({ items: [{ call, index }] }))
    : partitionToolCallBatches(options.calls);
  for (const { items } of batches) {
    if (items.some(({ call }) => !PARALLEL_READ_ONLY_TOOLS.has(call.function.name))) {
      await options.beforeEffect();
    }
    const results = await Promise.all(items.map(({ call }) => options.dispatch(call)));
    await options.commit(results, options.calls.slice(items[items.length - 1].index + 1));
  }
}
