import type { Sandbox } from "@daytona/sdk";
import { describe, expect, it, vi } from "vitest";
import {
  cloneComparisonImages, compareClone,
  wakeSandbox, ensurePreviewUrl,
  buildDevServerCommand,
  clonePublishedDependenciesCommand,
  devServerLogPath,
  getPreviewHealth,
  isDirectPreviewProxyConfigured,
  isHealthyPreviewStatus,
  publishedAutoStopMinutes,
  publishedBuildLimitsSource,
  publishedProxyHeaders,
} from "./daytona";

it("pairs first and worst REA-Web tiles and keeps usable evidence when one file is missing", async () => {
  const sandbox = sandboxReturning("Overall mismatch: 4%\nOverall mismatch: 8%");
  const fs = {
    getFileDetails: vi.fn(async () => ({ size: 200 })),
    downloadFile: vi.fn(async (path: string) => {
      if (path.endsWith("report.json")) return Buffer.from(JSON.stringify({
        heightDeltaPx: -50, firstDivergingTile: 1, worstTiles: [3], strictMismatchPercent: 9.00012,
        colorShifts: [{ x: 0, y: 10, expected: "000000ff", actual: "ffffffff", extra: "ignore" },
          { x: 1, y: 1, expected: "bad", actual: "ffffffff" }],
      }));
      if (path.endsWith("desktop/tile-03.png")) throw new Error("missing");
      return Buffer.from("89504e470d0a1a0a", "hex");
    }),
  };
  Object.assign(sandbox, { fs });
  const result = await compareClone(sandbox, "/root/app", "fixture");
  expect(result).toMatchObject({ scores: [4, 8], gaps: null });
  expect(result?.layout[0]?.strict).toBe(9.00012);
  expect(result?.layout[0]?.shifts).toEqual([{ x: 0, y: 10, expected: "000000ff", actual: "ffffffff" }]);
  const images = await cloneComparisonImages(sandbox, "fixture", { ...result!, gaps: ["tabSetsWorking 0/1"] });
  expect(images.map(image => image.label.split(".")[0])).toEqual([
    "desktop tile 1", "mobile tile 1", "mobile tile 3", "reference interaction sheet tabs-1", "build interaction sheet tabs-1",
  ]);
});

function sandboxReturning(result: string) {
  return {
    getWorkDir: async () => "/root",
    process: {
      executeCommand: async () => ({ exitCode: 0, result }),
    },
  } as unknown as Sandbox;
}

describe("sandbox wake coordination", () => {
  it("does not wake incomplete previews", async () => {
    await expect(ensurePreviewUrl({ sandboxId: "offline", status: "error", previewUrl: null } as import("./types").Project)).resolves.toBeNull();
  });

  it.each(["starting", "stopped"])("waits for a concurrent start from %s", async state => {
    vi.useFakeTimers();
    try {
      const sandbox = {
        id: "race", state,
        start: vi.fn().mockRejectedValue(new Error("Sandbox state change in progress")),
        refreshData: vi.fn(async () => { sandbox.state = "started"; }),
      };
      const wake = () => wakeSandbox(sandbox as unknown as Sandbox);
      const result = Promise.all([wake(), wake()]);
      await vi.advanceTimersByTimeAsync(1500);
      await result;
      expect(sandbox.start).toHaveBeenCalledTimes(state === "starting" ? 0 : 1);
      expect(sandbox.state).toBe("started");
    } finally { vi.useRealTimers(); }
  });

  it("propagates unrelated errors and releases the lock", async () => {
    const sandbox = { id: "failed", state: "stopped", start: vi.fn().mockRejectedValueOnce(Error("Unauthorized")) };
    await expect(wakeSandbox(sandbox as unknown as Sandbox)).rejects.toThrow("Unauthorized");
    await wakeSandbox(sandbox as unknown as Sandbox);
    expect(sandbox.start).toHaveBeenCalledTimes(2);
  });
});

describe("getPreviewHealth", () => {
  it.each(["200", "204", "301"])("accepts HTTP %s as preview-ready", async (status) => {
    await expect(getPreviewHealth(sandboxReturning(`COGNIX_HTTP_${status}`))).resolves.toEqual({
      healthy: true,
      reachable: true,
      status,
    });
  });

  it.each(["404", "500"])("rejects reachable HTTP %s responses", async (status) => {
    await expect(getPreviewHealth(sandboxReturning(`COGNIX_HTTP_${status}`))).resolves.toEqual({
      healthy: false,
      reachable: true,
      status,
    });
  });

  it("distinguishes a closed port from an HTTP error", async () => {
    await expect(getPreviewHealth(sandboxReturning("curl failed\nCOGNIX_HTTP_000"))).resolves.toEqual({
      healthy: false,
      reachable: false,
      status: "000",
    });
  });
});

describe("isHealthyPreviewStatus", () => {
  it("accepts successful responses and redirects but rejects proxy failures", () => {
    expect(isHealthyPreviewStatus(200)).toBe(true);
    expect(isHealthyPreviewStatus(307)).toBe(true);
    expect(isHealthyPreviewStatus(404)).toBe(false);
    expect(isHealthyPreviewStatus(502)).toBe(false);
  });
});

describe("published dependency snapshots", () => {
  it("reuses the verified workspace dependency tree without a second package install", () => {
    const command = clonePublishedDependenciesCommand("/root/app/node_modules", "/root/release/node_modules");
    expect(command).toContain("cp -al");
    expect(command).toContain("ln -s");
    expect(command).not.toContain("npm install");
    expect(command).not.toContain("npm ci");
  });

  it("limits Next.js build worker discovery inside small sandboxes", () => {
    expect(publishedBuildLimitsSource).toContain("slice(0, 1)");
    expect(publishedBuildLimitsSource).toContain("availableParallelism = () => 1");
  });
});

describe("direct custom preview proxy configuration", () => {
  it("enables direct preview proxy only when both apps domain and edge secret exist", () => {
    expect(isDirectPreviewProxyConfigured({})).toBe(false);
    expect(isDirectPreviewProxyConfigured({ COGNIX_APPS_DOMAIN: "apps.curatorsite.in" })).toBe(false);
    expect(
      isDirectPreviewProxyConfigured({ COGNIX_APPS_DOMAIN: "apps.curatorsite.in", COGNIX_EDGE_SECRET: "secret-123" }),
    ).toBe(true);
  });

  it("parses scale-to-zero auto-stop minutes safely", () => {
    expect(publishedAutoStopMinutes({})).toBe(0);
    expect(publishedAutoStopMinutes({ COGNIX_PUBLISHED_AUTOSTOP_MINUTES: "15" })).toBe(15);
    expect(publishedAutoStopMinutes({ COGNIX_PUBLISHED_AUTOSTOP_MINUTES: "-5" })).toBe(0);
    expect(publishedAutoStopMinutes({ COGNIX_PUBLISHED_AUTOSTOP_MINUTES: "invalid" })).toBe(0);
  });

  it("builds Daytona custom preview proxy headers with token and forwarded host trust", () => {
    expect(publishedProxyHeaders({ token: "tok-xyz" }, "shop.example.com")).toEqual({
      "X-Daytona-Preview-Token": "tok-xyz",
      "X-Daytona-Skip-Preview-Warning": "true",
      "X-Daytona-Disable-CORS": "true",
      "X-Forwarded-Host": "shop.example.com",
      "X-Forwarded-Proto": "https",
      "X-Daytona-Trust-Forwarded-Host": "true",
    });
  });

  it("tees dev-server output outside the project root with COGNIX_HOSTED_PREVIEW and worker limits enabled", () => {
    expect(devServerLogPath("/home/daytona/app")).toBe("/home/daytona/.cognix-dev-server.log");
    const cmd = buildDevServerCommand("/home/daytona/app", 3000);
    expect(cmd).toContain("COGNIX_HOSTED_PREVIEW=1");
    expect(cmd).toContain("--max-old-space-size=512");
    expect(cmd).toContain("npm run start");
    expect(cmd).toContain("npm run dev");
    expect(cmd).toContain(".cognix-runtime-limits.cjs");
    expect(cmd).toContain("tee -a '/home/daytona/.cognix-dev-server.log'");
    expect(cmd).not.toContain("/home/daytona/app/.cognix-dev-server.log");
  });
});
