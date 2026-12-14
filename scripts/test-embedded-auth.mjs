// Run with node --import tsx. Install fixture dependencies separately under scratch/reliability-test.
import { createRequire } from "node:module";
import { randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { resolve, join } from "node:path";
import assert from "node:assert/strict";
const require = createRequire(import.meta.url);
const { PROFILE_OVERLAYS, DATABASE_WITH_AUTH_SCHEMA_TS } = require("../src/lib/scaffold/profiles.ts");
const { generateDrizzleJson, generateMigration } = require("drizzle-kit/api");
const dir = mkdtempSync(resolve("scratch/reliability-test/embedded-"));
const fixture = createRequire(join(dir, "index.cjs"));
const { chromium } = fixture("playwright-core");
const { PGlite } = fixture("@electric-sql/pglite");
const { drizzle } = fixture("drizzle-orm/pglite");
const origin = "https://preview.example.test";
const host = "https://builder.example.org";
const pg = new PGlite();
let browser;
try {
  Object.assign(process.env, { COGNIX_HOSTED_PREVIEW: "1", BETTER_AUTH_URL: origin,
    COGNIX_AUTH_ORIGINS: origin, BETTER_AUTH_SECRET: randomBytes(32).toString("hex") });
  writeFileSync(join(dir,"schema.ts"), DATABASE_WITH_AUTH_SCHEMA_TS);
  const schema = fixture("./schema.ts");
  const sql = await generateMigration(generateDrizzleJson({}), generateDrizzleJson(schema));
  await pg.exec(sql.join(";\n"));
  globalThis.fixtureDb = drizzle(pg, { schema });
  const source = PROFILE_OVERLAYS.auth.files.find(f => f.path.endsWith("/auth.ts")).content;
  writeFileSync(join(dir,"auth.ts"), source.replace('import "server-only";', "")
    .replace('import { nextCookies } from "better-auth/next-js";', "")
    .replace('import { db } from "./db";', "const db = globalThis.fixtureDb;")
    .replace("plugins: [nextCookies()]", "plugins: []"));
  const { auth } = fixture("./auth.ts");
  browser = await chromium.launch({channel: process.env.TEST_BROWSER || "msedge"});
  const page = await browser.newPage();
  await page.route("**/*", async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin === host) return route.fulfill({contentType:"text/html", body:'<iframe src="'+origin+'/"></iframe>'});
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/") return route.fulfill({contentType:"text/html", body:"Preview"});
    const response = await auth.handler(new Request(req.url(), {
      method: req.method(), headers: await req.allHeaders(), body: req.postData() ?? undefined,
    }));
    const headers = Object.fromEntries(response.headers);
    const cookies = response.headers.getSetCookie();
    if (cookies.length) headers["set-cookie"] = cookies.join("\n");
    return route.fulfill({status: response.status, headers, body: await response.text()});
  });
  const account = {name:"Fixture",email:"fixture@example.test",password:randomBytes(16).toString("hex")};
  const call = (path, data) => page.frame({url: origin + "/"}).evaluate(async ([path,data]) => {
    const response = await fetch("/api/auth/"+path, data ? {
      method:"POST", headers:{"Content-Type":"application/json"},body:JSON.stringify(data),
    } : {});
    const json = await response.json();
    return path === "get-session" ? Boolean(json?.user) : response.status;
  }, [path,data]);
  await page.goto(host);
  assert.equal(await call("get-session"),false);
  assert.equal(await call("sign-up/email",account),200);
  await page.reload();
  assert.equal(await call("get-session"),true);
  assert.equal(await call("sign-out",{}),200);
  assert.equal(await call("get-session"),false);
  assert.equal(await call("sign-in/email",account),200);
  assert.equal(await call("get-session"),true);
  console.log("PASS: Cross-site iframe signup, refresh, logout and sign-in");
} finally {
  await browser?.close();
  await pg.close();
  rmSync(dir,{recursive:true,force:true});
}
