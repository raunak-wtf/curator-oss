import { z } from "zod";

// Run inside the generated app's sandbox. Never install dependencies or launch a host browser.
export const browserProbe = `
(async () => {
  const baked = "/opt/curator-browser/node_modules/playwright";
  const bundled = require("node:fs").existsSync(baked);
  if (bundled) process.env.PLAYWRIGHT_BROWSERS_PATH = "0";
  const { chromium } = require(bundled ? baked : "playwright");
  const url = process.argv[1];
  const browser = await chromium.launch({ timeout: 5000 });
  try {
    const page = await browser.newPage();
    await page.route("**/*", route => {
      const request = route.request();
      if (request.isNavigationRequest() && request.frame() === page.mainFrame() &&
          new URL(request.url()).origin !== new URL(url).origin) return route.abort();
      return route.continue();
    });
    let errors = 0, failedRequests = 0;
    page.on("pageerror", () => errors++);
    page.on("console", msg => { if (msg.type() === "error") errors++; });
    page.on("requestfailed", request => {
      if (request.failure()?.errorText !== "net::ERR_ABORTED") failedRequests++;
    });
    page.on("response", res => { if (res.status() >= 400) failedRequests++; });
    const layouts = [];
    for (const width of [390, 768, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      const response = await page.goto(url, { timeout: 6000, waitUntil: "load" });
      if (!response?.ok() || new URL(page.url()).origin !== new URL(url).origin) throw Error();
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      await page.waitForTimeout(350);
      layouts.push(await page.evaluate(() => ({
        width: innerWidth,
        overflow: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
        hasContent: Boolean(document.body.innerText.trim() || document.querySelector("img,video,canvas,svg")),
        missingAlt: document.querySelectorAll("img:not([alt])").length,
        brokenImages: Array.from(document.images).filter(img => img.complete && !img.naturalWidth).length
      })));
    }
    console.log(JSON.stringify({ layouts, errors, failedRequests }));
  } finally {
    await browser.close();
  }
})().catch(() => { process.exitCode = 1; });
`;

const count = z.number().int().nonnegative();
const layout = z.object({
  width: count, overflow: count, hasContent: z.boolean(), missingAlt: count, brokenImages: count,
});

export function parseBrowserProbe(output: string) {
  try {
    const report = z.object({
      layouts: z.array(layout).length(3), errors: count, failedRequests: count,
    }).parse(JSON.parse(output.trim()));
    if (!report.layouts.every((row, i) => row.width === [390, 768, 1440][i])) return null;
    const clean = !report.errors && !report.failedRequests && report.layouts.every(row =>
      row.hasContent && !row.overflow && !row.missingAlt && !row.brokenImages);
    return { ...report, clean };
  } catch {
    return null;
  }
}
