import { expect, it } from "vitest";
import type { ChatCompletionMessageParam as Message } from "openai/resources/chat/completions";
import { approximateMessageChars, completionReminders, reduceRepeatedReads } from "./turn-context";
import { compactAgentMessages } from "./context-compaction";

function batch(ids: string[], name = "read_file", content = "x".repeat(10000), args = "{}"): Message[] {
  return [
    { role: "assistant", content: null, tool_calls: ids.map(id => ({
      type: "function", id, function: { name, arguments: args },
    })) },
    ...ids.map(id => ({ role: "tool" as const, tool_call_id: id, content })),
  ];
}

it("sends one full copy of identical reads and preserves every tool call ID", () => {
  const messages = [...batch(["a"]), ...batch(["b"]), ...batch(["c"])];
  const result = reduceRepeatedReads(messages);
  expect(approximateMessageChars(result)).toBeLessThan(10200);
  expect(approximateMessageChars(messages)).toBe(30000);
  expect(result.at(-1)).toBe(messages.at(-1));
  expect(result.filter(m => m.role === "tool").map(m => m.tool_call_id)).toEqual(["a","b","c"]);
});
it("preserves changed content, different ranges and command results", () => {
  const messages = [...batch(["a"]), ...batch(["b"], "read_file", "y".repeat(10000)),
    ...batch(["c"], "read_file", undefined, '{"startLine":2}'), ...batch(["d","e"], "run_command")];
  expect(reduceRepeatedReads(messages)).toBe(messages);
});
it("keeps the latest large parallel wave available after compaction", () => {
  const wave = batch(["a","b","c","d","e"]);
  const result = compactAgentMessages([{ role: "user", content: "start" }, ...wave], {
    originalPrompt: "start", mode: "build", changedFiles: [], unresolvedErrors: [], verifiedChecks: [],
  });
  expect(result.slice(1)).toEqual(wave);
});
it("keeps a completed tool wave together with a trailing output-limit reminder", () => {
  const wave = batch(["a","b","c","d"], "write_file", "Saved");
  const reminder: Message = { role: "user", content: "Retry only missing work." };
  const result = compactAgentMessages([...wave, reminder], {
    originalPrompt: "start", mode: "build", changedFiles: [], unresolvedErrors: [], verifiedChecks: [],
  });
  expect(result.slice(1)).toEqual([...wave, reminder]);
});
it("combines outstanding checks without requesting another successful build", () => {
  const message = completionReminders({buildPassed:true, previewReady:false, reviewDesign:true, guideRead:true, inspected:false});
  expect(message).toContain("inspect_preview");
  expect(message).toContain("get_preview_url");
  expect(message).not.toMatch(/npm run build|design guide|install/i);
});
