import { expect, it, vi } from "vitest";
import { finishRequest, verificationRoutes, requestedPages, shouldRecheckBuild, verifyFinish } from "./build-finish";
import type { AccumulatedToolCall } from "./model-stream";
import { executeToolWaves } from "./tool-batching";

const call = (name: string, input: object): AccumulatedToolCall => ({
  id: name, type: "function", function: { name, arguments: JSON.stringify(input) },
});
const command = {
  command: "npm run build",
  finish: { summary: "Added the studio site.", routes: ["/", "/contact"] },
};
const batch = {
  calls: [call("write_file", { path: "src/app/page.tsx" }), call("run_command", command)],
  completeStream: true, savedWrites: 1, passedFinalCommand: true,
  changedPaths: new Set(["src/app/page.tsx", "src/app/services/page.tsx", "app/pricing/page.jsx"]),
};

it("rechecks stale starter builds on summary or repeated inspection only", () => {
  const state = { starter: true, cloudEnabled: false, dirtyAfterBuild: true, completeStream: true,
    summary: false, inspectionTurns: 2 };
  expect(shouldRecheckBuild(state)).toBe(true);
  expect(shouldRecheckBuild({ ...state, summary: true, inspectionTurns: 0 })).toBe(true);
  for (const change of [{ starter: false }, { cloudEnabled: true }, { dirtyAfterBuild: false },
    { completeStream: false }, { inspectionTurns: 1 }]) {
    expect(shouldRecheckBuild({ ...state, ...change })).toBe(false);
  }
});

it("hands off all static pages after writes and a successful final build", async () => {
  const order: string[] = [];
  await executeToolWaves({
    calls: batch.calls, serial: false, beforeEffect: async () => {}, commit: async () => {},
    dispatch: async item => { order.push(item.function.name); },
  });
  const finish = finishRequest(batch)!;
  expect(finish.routes).toEqual(["/", "/contact", "/services", "/pricing"]);
  const inspect = vi.fn(async () => { order.push("inspect"); return null; });
  expect(await verifyFinish(finish.routes, inspect, () => true)).toBeNull();
  expect(inspect).toHaveBeenCalledWith(finish.routes);
  expect(order).toEqual(["write_file", "run_command", "inspect"]);
});

it("probes explicitly requested pages even when the agent skipped their files", () => {
  const requested = requestedPages("Required routes: /, /team, /team/about.\nPages: /api/reset, //other, /../x, /a?b");
  expect(requested).toEqual(["/", "/team", "/team/about"]);
  expect(finishRequest({ ...batch, requested })?.routes).toContain("/team");
});

it("keeps required pages from inline briefs and Markdown lists in the verification plan", () => {
  const prompt = "Create a travel site. Pages: / and /journeys. Include a link from home to /journeys.\n" +
    "**Required routes:**\n- `/checkout` — payment form\n- /confirmed\n- /checkout\n" +
    "API routes: /secret, /api/payment.\n- /not-a-page\nRemove routes: /obsolete";
  expect(requestedPages(prompt)).toEqual(["/", "/journeys", "/checkout", "/confirmed"]);
  expect(requestedPages("Pages:\n1. /shop\n2. /shop/cart\n3. /_next/dev\n4. //external")).toEqual(["/shop", "/shop/cart"]);
});

it("preserves the union of required and changed pages across ten-page probe batches", () => {
  const requested = Array.from({ length: 11 }, (_, i) => "/" + i);
  const finish = finishRequest({ ...batch, requested });
  expect(finish?.routes).toEqual(["/", ...requested, "/contact", "/services", "/pricing"]);
  const tooMany = { ...command, finish: { ...command.finish, routes: requested } };
  expect(finishRequest({ ...batch, calls: [call("run_command", tooMany)], savedWrites: 0 })).toBeNull();
});

it("covers static Pages Router entries without probing framework internals or API handlers", () => {
  const files = new Set(["src/pages/index.tsx", "pages/help/index.tsx", "src/pages/blog/post.jsx", "pages/api/checkout.ts",
    "pages/blog/[slug].tsx", "pages/_app.tsx", "pages/_document.tsx", "pages/_error.tsx", "pages/404.tsx", "pages/500.tsx"]);
  expect(verificationRoutes(files, ["/api/login", "/_next/dev"])).toEqual(["/", "/help", "/blog/post"]);
});

it("retains grouped static pages on rechecks without inventing dynamic paths", () => {
  const files = new Set(["src/app/(studio)/projects/page.tsx", "src/app/projects/[slug]/page.tsx"]);
  const required = new Set(["/contact", "/projects/example"]);
  expect(verificationRoutes(files, required)).toEqual(["/", "/contact", "/projects/example", "/projects"]);
  expect(verificationRoutes(files, required)).not.toEqual(["/"]);
});

it("keeps partial streams, denied writes, failed commands and empty projects in the loop", () => {
  for (const change of [
    { completeStream: false }, { savedWrites: 0 }, { passedFinalCommand: false },
    { changedPaths: new Set<string>() }, { calls: batch.calls.map(c => ({ ...c, truncatedJson: true })) },
    { calls: [...batch.calls].reverse() },
  ]) expect(finishRequest({ ...batch, ...change })).toBeNull();
});

it("rejects implicit completion, unsafe paths and builds in other directories", () => {
  for (const change of [
    { finish: undefined }, { directory: "demo" }, { background: true },
    { command: "npm run build || true" }, { command: "npm run dev" },
    ...["//example.org", "/../other", "/?q=x", "/a//b", "https://example.org"].map(path =>
      ({ finish: { ...command.finish, routes: [path] } })),
  ]) expect(finishRequest({ ...batch, calls: [call("run_command", { ...command, ...change })], savedWrites: 0 })).toBeNull();
});

it("returns failures to the agent and never treats HTTP alone as browser verification", async () => {
  expect(await verifyFinish(["/"], async () => "Route failed", () => true)).toBe("Route failed");
  expect(await verifyFinish(["/"], async () => null, () => false)).toContain("unavailable");
});

it("honors a clean root build handoff without reusing a cached result", () => {
  const input = { ...command, command: "rm -rf .next && npm run build" };
  const finish = finishRequest({ ...batch, calls: [call("run_command", input)], savedWrites: 0 });
  expect(finish?.summary).toBe(command.finish.summary);
  expect(finish?.routes).toContain("/services");
});
