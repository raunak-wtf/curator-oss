import { expect, it } from "vitest";
import { executeToolWaves } from "./tool-batching";
import type { AccumulatedToolCall } from "./model-stream";

function call(name: string, id: string): AccumulatedToolCall {
  return { type: "function", id, function: { name, arguments: JSON.stringify({ path: id }) } };
}

it("restores only the untouched suffix of a mixed tool turn", async () => {
  const calls = [call("write_file","a"), call("write_file","b"), call("run_command","c"), call("read_file","d")];
  const messages: string[] = [];
  const effects: string[] = [];
  let saved = calls;
  const run = () => executeToolWaves({
    calls: saved, serial: false,
    beforeEffect: async () => { effects.push("guard"); },
    dispatch: async item => {
      effects.push(item.id);
      if (item.id === "a") await new Promise(resolve => setTimeout(resolve, 5));
      return item.id;
    },
    commit: async (results, remaining) => {
      messages.push(...results);
      saved = remaining;
      if (messages.length === 2) throw Error("interrupted");
    },
  });
  await expect(run()).rejects.toThrow("interrupted");
  expect(saved.map(item => item.id)).toEqual(["c","d"]);
  await run();
  expect(messages).toEqual(["a","b","c","d"]);
  expect(effects).toEqual(["guard","a","b","guard","c","d"]);
});

it("does not dispatch writes when the worker loses ownership", async () => {
  const effects: string[] = [];
  await expect(executeToolWaves({
    calls: [call("write_file","a")], serial: true,
    beforeEffect: async () => { throw Error("cancelled"); },
    dispatch: async item => effects.push(item.id),
    commit: async () => {},
  })).rejects.toThrow("cancelled");
  expect(effects).toEqual([]);
});
