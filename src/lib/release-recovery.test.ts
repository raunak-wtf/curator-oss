import type { Sandbox } from "@daytona/sdk";
import { describe, expect, it } from "vitest";
import { activateCandidate } from "./daytona";

function release(failAt: string) {
  const files = new Map([["current", "old"], ["stage", "new"]]);
  let running: string | undefined = "old";
  const sandbox = { process: {
    executeCommand: async (cmd: string) => {
      const [, from, to] = cmd.match(/mv -- '([^']+)' '([^']+)'$/) ?? [];
      if (failAt === from || !files.has(from) || files.has(to)) return { exitCode: 1 };
      files.set(to, files.get(from)!);
      files.delete(from);
      return { exitCode: 0 };
    },
  } } as unknown as Sandbox;
  return {
    files, running: () => running,
    activate: () => activateCandidate({
      sandbox, root: "app", current: "current", previous: "backup", candidate: "stage", hadCurrent: true,
      stop: async () => { running = undefined; },
      start: async rollback => {
        running = files.get("current");
        if (!rollback && failAt === "proxy") throw Error("proxy failed");
        if (failAt === "both") throw Error("server failed");
        return running;
      },
    }),
  };
}

describe("release rollback", () => {
  it.each(["current", "stage", "proxy"])("restores the previous process on %s failure", async fault => {
    const fixture = release(fault);
    await expect(fixture.activate()).rejects.toThrow();
    expect(fixture.files.get("current")).toBe("old");
    expect(fixture.running()).toBe("old");
  });
  it("retains a backup after a successful switch", async () => {
    const fixture = release("none");
    await expect(fixture.activate()).resolves.toBe("new");
    expect(fixture.files.get("backup")).toBe("old");
  });
  it("surfaces a failed recovery", async () => {
    await expect(release("both").activate()).rejects.toThrow(/rollback failed/);
  });
});
