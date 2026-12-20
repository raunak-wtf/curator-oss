import { chromium } from 'playwright-core';
import { fail } from './common.mjs';

/** Starts installed Chrome or Edge, falling back to a Playwright-managed Chromium. */
export async function launchBrowser() {
  // Curator's baked Playwright browser. Remote probes may resolve only the validated origin.
  if (process.env.REA_BROWSER) {
    const args = process.env.REA_PIN ? ['--host-resolver-rules=' + process.env.REA_PIN, '--disable-quic'] : [];
    return chromium.launch({ executablePath: process.env.REA_BROWSER, args, headless: true });
  }
  const attempts = [{ channel: 'chrome' }, { channel: 'msedge' }, {}];
  const errors = [];
  for (const options of attempts) {
    try {
      return await chromium.launch({ headless: true, ...options });
    } catch (error) {
      errors.push(`${options.channel ?? 'bundled chromium'}: ${error.message.split('\n')[0]}`);
    }
  }
  return fail(
    `no Chromium-based browser could be started.\n${errors.join('\n')}\nInstall one with: npx playwright-core install chromium`,
  );
}
