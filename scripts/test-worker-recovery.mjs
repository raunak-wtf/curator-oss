// Run with node --import tsx scripts/test-worker-recovery.mjs and the Temporal CLI on PATH.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync, readFileSync, appendFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { createServer as httpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { Client, Connection } from "@temporalio/client";
import { Context } from "@temporalio/activity";
import { NativeConnection, Worker } from "@temporalio/worker";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { executeToolWaves } = require("../src/lib/ai/tool-batching.ts");
const { sealTurn, openTurn } = require("../src/lib/temporal/run-checkpoint.ts");

async function worker(address, taskQueue, dir) {
  const connection = await NativeConnection.connect({ address });
  const state = join(dir, "state");
  const log = join(dir, "effects");
  const instance = await Worker.create({
    connection, taskQueue, workflowsPath: fileURLToPath(new URL("./recovery-test-workflow.mjs", import.meta.url)),
    activities: {
      async processBatch() {
        const { attempt } = Context.current().info;
        if (attempt > 1 && readFileSync(state, "utf8") === "executing") {
          assert.throws(() => openTurn(taskQueue, { phase: "executing", payload: null }), /unconfirmed operation/);
          return "review";
        }
        const calls = attempt === 1
          ? ["one", "two"].map(id => ({ id, type: "function", function: { name: "run_command", arguments: "{}" } }))
          : openTurn(taskQueue, { phase: "ready", payload: readFileSync(state, "utf8") }).pendingCalls;
        await executeToolWaves({
          calls, serial: false,
          beforeEffect: async () => writeFileSync(state, "executing"),
          dispatch: async call => {
            if (process.env.RECOVERY_TEST_URL) {
              await fetch(process.env.RECOVERY_TEST_URL, { method: "POST", body: call.id });
              throw Error("Write unexpectedly acknowledged");
            }
            appendFileSync(log, call.id + "\n");
            return call.id;
          },
          commit: async (_, pendingCalls) => {
            if (pendingCalls.length) {
              writeFileSync(state, sealTurn(taskQueue, { nextTurn: 2, sandboxId: "fixture", pendingCalls }));
              process.exit(42);
            }
          },
        });
        return attempt;
      },
    },
  });
  await instance.run();
}

async function test(interruptWrite) {
  const listener = createServer();
  await new Promise(resolve => listener.listen(0, "127.0.0.1", resolve));
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  const address = "127.0.0.1:" + port;
  const dir = mkdtempSync(join(tmpdir(), "curator-worker-"));
  const taskQueue = randomUUID();
  const server = spawn("temporal", ["server", "start-dev", "--headless", "--ip", "127.0.0.1", "--port", String(port)],
    { windowsHide: true, stdio: "ignore" });
  const key = randomBytes(32).toString("base64");
  let child, connection;
  const writes = [];
  const sink = httpServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    // Simulate a remote service completing the write after its caller disappears.
    child.kill();
    await delay(100);
    writes.push(body);
    response.end();
  });
  if (interruptWrite) await new Promise(resolve => sink.listen(0, "127.0.0.1", resolve));
  const launch = () => spawn(process.execPath, ["--import", "tsx", process.argv[1], address, taskQueue, dir], {
    env: { ...process.env, COGNIX_SECRETS_KEY: key,
      RECOVERY_TEST_URL: interruptWrite ? "http://127.0.0.1:" + sink.address().port : "",
    }, windowsHide: true, stdio: "inherit",
  });
  try {
    for (let i = 0; i < 30 && !connection; i++) {
      await delay(300);
      connection = await Connection.connect({ address, connectTimeout: 1000 }).catch(() => undefined);
    }
    assert.ok(connection, "Local Temporal did not start");
    const client = new Client({ connection });
    const handle = await client.workflow.start("recoverySmoke", {
      taskQueue, workflowId: taskQueue, workflowExecutionTimeout: "60 seconds",
    });
    child = launch();
    const code = await Promise.race([new Promise(resolve => child.once("exit", resolve)), delay(30000, -1, { ref: false })]);
    if (interruptWrite) assert.equal(readFileSync(join(dir, "state"), "utf8"), "executing");
    else assert.equal(code, 42, "First worker must stop after committing the first wave");
    child = launch();
    if (interruptWrite) {
      assert.equal(await handle.result(), "review");
      assert.deepEqual(writes, ["one"]);
      console.log("PASS: Interrupted write completed once and redelivery required review.");
      return;
    }
    assert.equal(await handle.result(), 2);
    assert.equal(readFileSync(join(dir, "effects"), "utf8"), "one\ntwo\n");
    console.log("PASS: Temporal redelivered the activity and each synthetic effect ran once.");
  } finally {
    child?.kill();
    if (interruptWrite) sink.close();
    await connection?.close();
    server.kill();
    rmSync(dir, { recursive: true, force: true });
  }
}
if (process.argv[2]) await worker(...process.argv.slice(2));
else {
  await test(false);
  await test(true);
}
