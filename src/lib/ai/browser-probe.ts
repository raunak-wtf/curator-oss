import { z } from "zod";

/** Next can commit HTTP 200 before a server component fails. */
export function hasPreviewErrorPage(response: string) {
  return /<html\b[^>]*\bid=["']__next_error__["']|NEXT_HTTP_ERROR_FALLBACK;404|Application error: a (?:client|server)-side exception/i.test(response);
}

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
    // Next dev hot reload can disconnect without affecting the page under test.
    page.on("console", msg => {
      if (msg.type() === "error" && !(msg.text().startsWith("WebSocket connection to") &&
          msg.text().includes("/_next/hmr?"))) errors++;
    });
    page.on("requestfailed", request => {
      if (request.failure()?.errorText !== "net::ERR_ABORTED") failedRequests++;
    });
    page.on("response", res => { if (res.status() >= 400) failedRequests++; });
    const layouts = [];
    const visibleContent = () => {
      const visible = el => el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
        !el.closest("nextjs-portal,script,style,noscript,template,[hidden]");
      const onscreen = rect => rect.width > 0 && rect.height > 0 && rect.right > 0 &&
        rect.bottom > 0 && rect.left < innerWidth && rect.top < innerHeight;
      const text = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      const range = document.createRange();
      while (text.nextNode()) {
        const node = text.currentNode;
        if (!node.textContent.trim() || !visible(node.parentElement)) continue;
        range.selectNodeContents(node);
        if (onscreen(range.getBoundingClientRect())) return true;
      }
      return [...document.querySelectorAll("img,video,canvas,svg,input,textarea,iframe")].some(el =>
        visible(el) && onscreen(el.getBoundingClientRect()) && (!(el instanceof HTMLImageElement) || el.naturalWidth > 0));
    };
    for (const width of [390, 768, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      const response = await page.goto(url, { timeout: 6000, waitUntil: "load" });
      if (!response?.ok() || new URL(page.url()).origin !== new URL(url).origin) throw Error();
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      await page.waitForTimeout(350);
      await page.waitForFunction(visibleContent, null, { timeout: 1800 }).catch(() => {});
      const hasContent = await page.evaluate(visibleContent);
      layouts.push(await page.evaluate(hasContent => ({
        width: innerWidth,
        overflow: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
        hasContent,
        missingAlt: document.querySelectorAll("img:not([alt])").length,
        brokenImages: Array.from(document.images).filter(img => img.complete && !img.naturalWidth).length
      }), hasContent));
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
