// node --env-file=.env.local --import tsx scripts/test-preview-recovery.mjs
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
const { withReleaseFixture, getProjectRoot, renderedHomepage, restartDevelopmentPreview,
  saveVerifiedPreview, recoverVerifiedPreview, leaveRecoveredPreview } =
  createRequire(import.meta.url)("../src/lib/daytona.ts");

await withReleaseFixture(async sandbox => {
  const project = { id: randomUUID(), sandboxId: sandbox.id };
  const root = await getProjectRoot(sandbox);
  const setup = await sandbox.process.executeCommand("mkdir -p app/node_modules app/.next && echo fixture > app/.next/BUILD_ID");
  assert.equal(setup.exitCode, 0);
  await sandbox.fs.uploadFile(Buffer.from(JSON.stringify({ scripts: { start: "node server.cjs" } })), "app/package.json");
  const script = `require("node:http").createServer((req,res)=>{
    res.setHeader("Content-Type", "text/html");
    const version=require("node:fs").readFileSync("version","utf8");
    if (version==="good" && req.url==="/") return res.writeHead(307,{Location:"/sign-in"}).end();
    res.end(version==="good"?"<main>Sign in</main>":"<main></main><div style='opacity:0'>Hidden</div><svg hidden></svg>");
  }).listen(3000,"0.0.0.0");`;
  await sandbox.fs.uploadFile(Buffer.from(script), "app/server.cjs");
  const version = value => sandbox.fs.uploadFile(Buffer.from(value), "app/version");
  await version("good");
  await restartDevelopmentPreview(sandbox, project, root);
  assert.equal(await renderedHomepage(sandbox, root), true);
  assert.equal(await saveVerifiedPreview(sandbox, root), true);
  console.log("PASS same-origin redirect and snapshot");
  await version("bad");
  assert.equal(await renderedHomepage(sandbox, root), false);
  console.log("PASS blank HTTP 200 with hidden elements rejected");
  assert.equal(await recoverVerifiedPreview(sandbox, project, root), true);
  assert.equal((await sandbox.fs.downloadFile("app/version")).toString(), "bad");
  await leaveRecoveredPreview(sandbox, project, root);
  console.log("PASS previous preview restored without overwriting edits");
}, true);
