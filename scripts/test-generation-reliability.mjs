// node --env-file=.env.local --import tsx scripts/test-generation-reliability.mjs
// Uses a disposable Daytona starter. No production records, model or cloud provisioning.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";

delete process.env.DATABASE_URL;
const require = createRequire(import.meta.url);
const daytona = require("../src/lib/daytona.ts");
const { executeAgentTool } = require("../src/lib/ai/tools.ts");

await daytona.withReleaseFixture(async sandbox => {
  const project = { id: randomUUID(), sandboxId: sandbox.id, mode: "code" };
  const root = await daytona.getProjectRoot(sandbox);
  const put = (file, source) => sandbox.fs.uploadFile(Buffer.from(source), "app/" + file);
  const setup = await sandbox.process.executeCommand("mkdir -p app/src app/.next app/node_modules && cp -a /opt/cognix/starter-*/node_modules/typescript app/node_modules/");
  assert.equal(setup.exitCode, 0);
  await put("tsconfig.json", JSON.stringify({ include: ["src/**/*.ts"], compilerOptions: { types: [] } }));
  await put("src/data.ts", "export type Trip = { guests: number; month: number };");
  const page = "import type { Trip } from './data'; declare const trip: Trip; export const total = trip.";
  await put("src/page.ts", page + "maxGuests + trip.months;");
  const broken = await daytona.inspectProjectContracts(sandbox, root);
  assert.match(broken?.definitions ?? "", /Trip\{guests,month\}/);
  assert.match(broken.errors, /maxGuests/);
  assert.match(broken.errors, /months/);
  await put("src/page.ts", page + "guests + trip.month;");
  assert.equal((await daytona.inspectProjectContracts(sandbox, root))?.errors, "");
  console.log("Shared contract failure and repair verified");

  // Emulate a built app with a deterministic server. Include a blank secondary HTTP 200.
  await put("package.json", JSON.stringify({ scripts: { start: "node server.cjs" } }));
  await put(".next/BUILD_ID", "verified-fixture");
  await put("server.cjs", `require('node:http').createServer((req,res)=>{
    res.setHeader('content-type','text/html');
    res.end(req.url==='/blank' ? '<body></body>' : '<main>Working journey</main>');
  }).listen(3000,'0.0.0.0')`);
  await daytona.restartDevelopmentPreview(sandbox, project, root);
  const inspect = route => executeAgentTool(project, sandbox, "inspect_preview", { routes: ["/", route] });
  assert.equal((await inspect("/journeys")).browserState, "clean");
  assert.equal((await inspect("/blank")).browserState, "issues");
  console.log("Blank secondary page rejected");
  assert.equal(await daytona.saveVerifiedPreview(sandbox, root), true);
  await daytona.stopDevelopmentPreview(sandbox, project, root);
  await put("server.cjs", "throw Error('failed edit')");
  assert.equal(await daytona.recoverVerifiedPreview(sandbox, project, root), true);
  const check = await sandbox.process.executeCommand("curl -fsS http://127.0.0.1:3000/journeys", root);
  assert.match(check.result, /Working journey/);
  assert.match((await sandbox.fs.downloadFile("app/server.cjs")).toString(), /failed edit/);
  console.log("Previous preview restored without overwriting edits");
}, true);
