import type { ChatCompletionMessageParam as Message } from "openai/resources/chat/completions";

const reads = new Set(["read_file", "read_files", "read_design_guide", "read_cloud_guide"]);

/** Keep the most recent full result. Never cache sandbox state across calls. */
export function reduceRepeatedReads(messages: Message[]): Message[] {
  const callers = new Map<string, string>();
  const latest = new Map<string, number>();
  let reduced: Message[] | undefined;
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (message.role === "assistant") {
      callers.clear();
      for (const call of message.tool_calls ?? []) {
        if (call.type === "function" && reads.has(call.function.name)) {
          callers.set(call.id, JSON.stringify([call.function.name, call.function.arguments]));
        }
      }
    }
    if (message.role !== "tool" || typeof message.content !== "string" || message.content.length < 1024) continue;
    const key = callers.get(message.tool_call_id);
    if (!key) continue;
    const previous = latest.get(key);
    if (previous !== undefined && messages[previous].content === message.content) {
      const index = previous;
      reduced ??= messages.slice();
      reduced[index] = { ...messages[index], content: "Identical read repeated later. See the newer result." } as Message;
    }
    latest.set(key, i);
  }
  return reduced ?? messages;
}

export function completionReminders(state: {
  buildPassed: boolean;
  previewReady: boolean;
  reviewDesign: boolean;
  guideRead: boolean;
  inspected: boolean;
}) {
  const tasks: string[] = [];
  if (!state.buildPassed) tasks.push("Run npm run build and fix any failures.");
  if (!state.previewReady) tasks.push("Start or repair the preview on port 3000 if needed, check read_preview_console and call get_preview_url.");
  if (state.reviewDesign) {
    if (!state.guideRead) tasks.push("Read the relevant design guide.");
    if (!state.inspected) tasks.push("Use inspect_preview on key routes. Fix layout and interaction issues, then recheck. Disclose unavailable browser checks.");
  }
  return tasks.join(" ");
}

export function approximateMessageChars(list: Message[]): number {
  let chars = 0;
  for (const msg of list) {
    if (typeof msg.content === "string") chars += msg.content.length;
    else if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (part && typeof part === "object" && "text" in part && typeof part.text === "string") {
          chars += part.text.length;
        } else {
          chars += 400;
        }
      }
    }
  }
  return chars;
}
