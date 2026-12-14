// node --env-file=.env.local --import tsx scripts/test-browser-image.mjs
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { withReleaseFixture, nextBuildRevision } = require("../src/lib/daytona.ts");
const { browserProbe, parseBrowserProbe } = require("../src/lib/ai/browser-probe.ts");

await withReleaseFixture(async sandbox => {
  const root = await sandbox.getWorkDir();
  assert.equal(await nextBuildRevision(sandbox, root), null);
  await sandbox.process.executeCommand("mkdir -p .next && echo one > .next/BUILD_ID");
  const revision = await nextBuildRevision(sandbox, root);
  assert.ok(revision);
  assert.equal(await nextBuildRevision(sandbox, root), revision);
  await sandbox.fs.uploadFile(Buffer.from("modified"), "page.tsx");
  assert.notEqual(await nextBuildRevision(sandbox, root), revision);
  console.log("PASS revision invalidation");
  const server = `require("node:http").createServer((req,res)=>{
    res.setHeader("Content-Type","text/html");
    res.end("<!doctype html><style>body{margin:0}main{width:"+
      (req.url==="/wide"?"540px":"100%")+"}</style><main>Preview</main>"+
      (req.url==="/broken"?"<script>throw Error('fixture')</script>":""));
  }).listen(3000,"127.0.0.1");`;
  await sandbox.fs.uploadFile(Buffer.from(server), "fixture.cjs");
  await sandbox.fs.uploadFile(Buffer.from(browserProbe.replace("process.argv[1]", "process.argv[2]")), "probe.cjs");
  await sandbox.process.createSession("browser-fixture");
  await sandbox.process.executeSessionCommand("browser-fixture", {command:"node fixture.cjs", runAsync:true}, 15);
  for (const route of ["/", "/wide", "/broken"]) {
    const result = await sandbox.process.executeCommand("timeout 28s node probe.cjs http://127.0.0.1:3000"+route, undefined, undefined, 32);
    assert.equal(result.exitCode, 0, result.result.slice(-500));
    const report = parseBrowserProbe(result.result);
    assert.ok(report);
    assert.equal(report.clean, route === "/");
    if (route === "/wide") assert.equal(report.layouts[0].overflow, 150);
    if (route === "/broken") assert.ok(report.errors > 0);
    console.log("PASS",route);
  }
}, true);
