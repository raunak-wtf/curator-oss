// node --import tsx scripts/test-clone-motion.mjs
// Requires an installed Edge/Chrome or REA_BROWSER. No provider or sandbox keys.
import assert from "node:assert/strict";
import { exec, execFile } from "node:child_process";
import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const { behaviorDiff, coverageLimits, motionSamples } = createRequire(import.meta.url)("../src/lib/ai/clone-motion.ts");
const run = promisify(execFile);
const dir = await mkdtemp(join(tmpdir(), "curator-motion-"));
const server = createServer((req, res) => {
  const frozen = req.url === "/frozen";
  res.setHeader("Content-Type", "text/html");
  res.end(`<!doctype html><style>
    body{margin:0}canvas{display:block;width:min(100%,680px);height:265px}
    ${req.url === "/covered" ? "canvas{pointer-events:none}" : ""}
  </style><canvas width="640" height="265"></canvas><canvas width="640" height="265"></canvas>
  <script>
    const [a,b]=document.querySelectorAll("canvas"), ctx=a.getContext("2d"), gl=b.getContext("webgl");
    let x=320,v=0,goal=320;
    a.onpointermove=e=>goal=e.clientX*640/a.clientWidth;
    function frame(t) {
      if (!${frozen}) { v=(v+(goal-x)*.08)*.89; x+=v; }
      ctx.fillStyle="#112344"; ctx.fillRect(0,0,640,265);
      ctx.fillStyle="#61ffda"; ctx.beginPath(); ctx.arc(x,135,42,0,Math.PI*2); ctx.fill();
      if (gl) {
        gl.clearColor(.1,.15,${frozen} ? .4 : .5+.45*Math.sin(t/500),1);
        gl.clear(gl.COLOR_BUFFER_BIT);
      }
      requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);
  </script>`);
});

async function probe(name, viewport) {
  const out = name + viewport;
  await run(process.execPath, ["probe.mjs", "http://127.0.0.1:" + server.address().port + "/" + name,
    "--viewport", viewport, "--out", out], { cwd: dir, timeout: 90000 });
  const report = JSON.parse(await readFile(join(dir, out, "report.json"), "utf8"));
  if (name === "covered") assert.ok(coverageLimits(report).includes("unobserved or covered surfaces"));
  else assert.deepEqual(coverageLimits(report), []);
  const samples = motionSamples(report);
  assert.equal(samples.find(s => s.label === "canvas 1").spec.bufferWidth, 640);
  const surface = samples.find(s => s.kind === "surface");
  assert.equal(surface.spec.colors[0].rgb, "#112344");
  assert.equal(surface.spec.colors[1].rgb, "#61ffda");
  assert.ok(surface.spec.trace.every(t => t.pageMs > 0 && /^#[a-f0-9]{6}$/.test(t.center)));
  assert.equal(samples.filter(s => s.kind === "surface").length, 2);
  return samples;
}

try {
  await cp("vendor/rea-web/skills/reverse-engineer-website/scripts", dir, { recursive: true,
    filter: path => !path.endsWith("node_modules") });
  await promisify(exec)("npm ci --ignore-scripts --no-audit --no-fund", { cwd: dir });
  // Load native bindings in a child so Windows releases the DLL before cleanup.
  await run(process.execPath, ["-e", `
    const sharp = require("sharp");
    Promise.all([0,1,2].map(count => sharp(Buffer.alloc(30000).fill(1, 0, count * 3),
      { raw: { width: 100, height: 100, channels: 3 } }).png().toFile(count + ".png"))).catch(e => { throw e; });
  `], { cwd: dir });
  for (const count of [0, 1, 2]) {
    await run(process.execPath, ["compare.mjs", "0.png", count + ".png", "--out", "check"], { cwd: dir });
    const result = JSON.parse(await readFile(join(dir, "check/report.json"), "utf8"));
    assert.equal(result.overallMismatchPercent, 0);
    assert.equal(result.strictMismatchPixels, count);
    assert.equal(result.strictMismatchPercent, count / 100);
    assert.equal(result.firstDivergingTile, count > 1 ? 1 : null);
  }
  console.log("PASS strict vs perceptual pixel counts at the 99.99% boundary");
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + server.address().port;
  for (const variant of ["matched", "frozen"]) {
    const { stdout } = await run(process.execPath, ["--input-type=module", "-e", `
      import { compareTimeline } from "./timeline.mjs";
      console.log(JSON.stringify(await compareTimeline("${origin}/reference", "${origin}/${variant}",
        [{ width: 390, height: 844 }, { width: 1440, height: 900 }])));
    `], { cwd: dir, timeout: 90000 });
    const frames = JSON.parse(stdout);
    assert.equal(frames.length, 6);
    for (const frame of frames) {
      if (variant === "matched") assert.equal(frame.strictMismatchPercent, 0);
      else assert.ok(frame.strictMismatchPercent > 0);
    }
    // A moving color can cross the frozen color within pixelmatch tolerance.
    if (variant === "frozen") {
      for (const width of [390, 1440]) {
        assert.ok(frames.some(frame => frame.width === width && frame.mismatchPercent > 0));
      }
    }
    console.log("PASS fixed-clock frames", variant);
  }
  for (const viewport of ["390x844", "1440x900"]) {
    const [reference, frozen, matched] = await Promise.all(["reference", "frozen", "matched"].map(name => probe(name, viewport)));
    assert.deepEqual(behaviorDiff(reference, frozen).map(d => d.kind), ["surface", "surface"],
      "Expected both a moving WebGL surface and a pointer-driven spring. Check browser WebGL support.");
    assert.deepEqual(behaviorDiff(reference, matched), []);
    console.log("PASS", viewport, "motion, frozen and matching variants");
  }
  await probe("covered", "390x844");
  console.log("PASS covered controls flagged");
} finally {
  server.close();
  await rm(dir, { recursive: true, force: true });
}
