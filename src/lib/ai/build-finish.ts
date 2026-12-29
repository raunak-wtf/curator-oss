import { z } from "zod";
import { rootBuildAttempt } from "./compiler-recovery";
import type { AccumulatedToolCall } from "./model-stream";

export const finishProperty = {
  type: "object",
  description: "On the final root build only, hand off verification to Curator once implementation is complete. Include all changed page routes and a concise user-facing summary without claiming checks passed.",
  properties: {
    summary: { type: "string", maxLength: 1200 },
    routes: { type: "array", items: { type: "string" }, maxItems: 10 },
  },
  required: ["summary", "routes"],
  additionalProperties: false,
};

// Only recover a previously attempted build invalidated by a subsequent edit.
// Inspections alone never imply the user request is complete.
export function shouldRecheckBuild(state: {
  dirtyAfterBuild: boolean;
  inspectionTurns: number;
  summary: boolean;
  completeStream: boolean;
  starter: boolean;
  cloudEnabled: boolean;
}) {
  return state.starter && !state.cloudEnabled && state.dirtyAfterBuild && state.completeStream &&
    (state.summary || state.inspectionTurns >= 2);
}

const route = z.string().max(250).regex(/^\/(?:[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*\/?)?$/);

/** Keep explicit page lists independent of the agent's proposed verification scope. */
export function requestedPages(prompt: string) {
  const paths = new Set<string>();
  for (const match of prompt.matchAll(/^[ \t]*(?:required[ \t]+)?(?:pages|routes)[ \t]*:[ \t]*([^\r\n]+)/gim)) {
    for (const item of match[1].replace(/\.$/, "").split(/,\s*|\s+and\s+/i)) {
      const path = item.trim().replace(/^`|`$/g, "");
      if (route.safeParse(path).success && !/^\/(?:api|_next)(?:\/|$)/.test(path)) paths.add(path);
    }
  }
  return [...paths];
}

const request = z.object({
  command: z.string(),
  directory: z.enum(["", "."]).optional(),
  background: z.literal(false).optional(),
  timeoutSeconds: z.number().optional(),
  finish: z.object({
    summary: z.string().trim().min(1).max(1200),
    routes: z.array(route).max(10),
  }),
}).strict();

export function verificationRoutes(changedPaths: ReadonlySet<string>, requested: Iterable<string>) {
  const routes = new Set(["/", ...requested]);
  for (const file of changedPaths) {
    const page = file.replace(/\/\([^/]+\)(?=\/)/g, "").match(/^(?:src\/)?app(\/.*)\/page\.[jt]sx?$/);
    if (page && route.safeParse(page[1]).success) routes.add(page[1]);
  }
  return [...routes];
}

export function finishRequest(batch: {
  calls: AccumulatedToolCall[];
  completeStream: boolean;
  savedWrites: number;
  passedFinalCommand: boolean;
  changedPaths: ReadonlySet<string>;
  requested?: string[];
}) {
  const { calls, completeStream, savedWrites, passedFinalCommand, changedPaths } = batch;
  const last = calls.at(-1);
  if (!completeStream || !passedFinalCommand || !changedPaths.size || last?.function.name !== "run_command" ||
    savedWrites !== calls.length - 1 || calls.some(call => call.truncatedJson)) return null;
  let input: unknown;
  try { input = JSON.parse(last.function.arguments); } catch { return null; }
  const parsed = request.safeParse(input);
  if (!parsed.success || !rootBuildAttempt(parsed.data.command, false)) return null;
  const routes = verificationRoutes(changedPaths, [...batch.requested ?? [], ...parsed.data.finish.routes]);
  if (routes.length > 10) return null;
  return { summary: parsed.data.finish.summary, routes: [...routes] };
}

export async function verifyFinish(
  routes: string[],
  inspect: (routes: string[]) => Promise<string | null>,
  ready: () => boolean,
) {
  const issue = await inspect(routes);
  if (issue) return issue;
  return ready() ? null : "Browser verification unavailable. Check the preview and report what remains unverified.";
}
