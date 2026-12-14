// node --env-file=.env.local --import tsx scripts/test-release-recovery.mjs
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
const { deployPublishedApp, withReleaseFixture } = createRequire(import.meta.url)("../src/lib/daytona.ts");
process.env.COGNIX_PUBLISHED_AUTOSTOP_MINUTES = "5";
await withReleaseFixture(async sandbox => {
  const project = { id: randomUUID(), sandboxId: sandbox.id };
  const prepare = await sandbox.process.executeCommand("mkdir -p app/node_modules");
  assert.equal(prepare.exitCode, 0);
  await sandbox.fs.uploadFile(Buffer.from(JSON.stringify({
    scripts: { build: "node --check server.cjs", start: "node server.cjs" },
  })), "app/package.json");
  async function publish(version) {
    const code = `require('node:http').createServer((req,res)=>{
      if ('${version}' === 'broken' && req.headers.host !== '127.0.0.1:3001') res.statusCode=503;
      res.end('${version}');
    }).listen(3001,'0.0.0.0');`;
    await sandbox.fs.uploadFile(Buffer.from(code), "app/server.cjs");
    return deployPublishedApp(project);
  }
  async function verify(version) {
    const {url} = await sandbox.getSignedPreviewUrl(3001, 120);
    const response = await fetch(url, { headers: { "X-Daytona-Skip-Preview-Warning": "true" }, signal: AbortSignal.timeout(10000) });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), version);
    console.log("Verified release", version);
  }
  await publish("original");
  await verify("original");
  await assert.rejects(publish("broken"), /public proxy did not become ready/);
  await verify("original");
  await publish("updated");
  await verify("updated");
}).catch(error => {
  console.error(error.name, error.status ?? "", String(error.message).replace(/https?:\/\/\S+/g, "[url]").slice(0,300));
  process.exitCode = 1;
});
