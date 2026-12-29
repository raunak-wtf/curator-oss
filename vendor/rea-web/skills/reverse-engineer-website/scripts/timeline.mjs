/**
 * Compare controlled local pages at fixed animation times in the same browser.
 * This is a separate diagnostic. Never replace the live page measurements.
 */
import { launchBrowser } from './lib/browser.mjs';
import sharp from 'sharp';
import pixelmatch from 'pixelmatch';

async function sample(browser, url, viewport) {
  const page = await browser.newPage({ viewport, deviceScaleFactor: 1, reducedMotion: 'no-preference' });
  try {
    const start = new Date('2025-01-01T00:00:00Z');
    await page.clock.install({ time: start });
    await page.clock.pauseAt(new Date(+start + 1000));
    // Start both rAF timelines at navigation zero. Browser clock installation
    // itself can otherwise introduce a different frame offset per context.
    await page.addInitScript(() => {
      let id = 0, time = 0;
      const queue = new Map();
      window.requestAnimationFrame = callback => {
        queue.set(++id, callback);
        return id;
      };
      window.cancelAnimationFrame = key => queue.delete(key);
      window.advanceFixtureFrame = () => {
        time += 16;
        for (const key of [...queue.keys()]) {
          const callback = queue.get(key);
          queue.delete(key);
          if (callback) callback(time);
        }
      };
    });
    const response = await page.goto(url, { waitUntil: 'load', timeout: 15000 });
    if (!response?.ok()) throw new Error('Fixture failed to load');
    await page.waitForLoadState('networkidle', { timeout: 5000 });
    const frames = [];
    for (const ms of [800, 1600, 2400]) {
      for (let tick = 0; tick < 50; tick++) {
        await page.clock.runFor(16);
        await page.evaluate(() => window.advanceFixtureFrame());
      }
      await page.waitForTimeout(100);
      const pixels = await sharp(await page.screenshot({ timeout: 5000 })).ensureAlpha().raw().toBuffer();
      frames.push({ ms, pixels });
    }
    return frames;
  } finally {
    await page.close();
  }
}

export async function compareTimeline(reference, build, viewports) {
  const browser = await launchBrowser();
  try {
    const measurements = [];
    for (const viewport of viewports) {
      const { width, height } = viewport;
      const [original, generated] = await Promise.all([reference, build].map(url => sample(browser, url, viewport)));
      for (const [i, { ms, pixels }] of original.entries()) {
        const actual = generated[i].pixels;
        let strict = 0;
        for (let j = 0; j < pixels.length; j += 4) {
          if (pixels.readUInt32LE(j) !== actual.readUInt32LE(j)) strict++;
        }
        const diff = pixelmatch(pixels, actual, null, width, height);
        measurements.push({ width, height, ms, strictMismatchPercent: strict * 100 / (width * height),
          mismatchPercent: diff * 100 / (width * height) });
      }
    }
    return measurements;
  } finally {
    await browser.close();
  }
}
