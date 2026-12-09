// Shared helpers for the e2e and axe scripts: browser launch and page waits.
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

export const BASE = process.env.BASE_URL ?? 'http://localhost:4300';
export const OUT = fileURLToPath(new URL('./out/', import.meta.url));

/** Launches Chrome with a fresh profile so the demo starts at invoice 1. `args` are appended to the default flags. */
export async function launch({ args = [] } = {}) {
  const userDataDir = await mkdtemp(join(tmpdir(), 'facturador-e2e-'));
  const browser = await puppeteer.launch({
    executablePath: process.env.CHROME_PATH ?? '/usr/bin/google-chrome',
    headless: true,
    userDataDir,
    args: ['--lang=es-AR', '--accept-lang=es-AR,es', '--no-first-run', ...args],
  });
  return {
    browser,
    async close() {
      await browser.close();
      await rm(userDataDir, { recursive: true, force: true });
    },
  };
}

export async function newPage(browser, { width = 1280, height = 900, scheme } = {}) {
  const page = await browser.newPage();
  await page.setViewport({ width, height });
  if (scheme) await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: scheme }]);
  page.setDefaultTimeout(15000);
  page.on('console', (m) => { if (['error', 'warn'].includes(m.type())) console.error(`  [console.${m.type()}] ${m.text()}`); });
  page.on('pageerror', (e) => console.error(`  [pageerror] ${e.message}`));
  return page;
}

/** Waits for text anywhere in the document body (also inside open dialogs). */
export async function waitForText(page, text, timeout = 15000) {
  await page.bringToFront(); // a background tab gets no animation frames, so Angular would not render
  const source = text instanceof RegExp ? text.source : null;
  return page.waitForFunction(
    (t, src) => { const body = document.body.innerText.replace(/\u2011/g, '-'); return src ? new RegExp(src).test(body) : body.includes(t); },
    { timeout },
    source ? '' : text,
    source,
  );
}

// Background tabs get no animation frames, so bring the page forward first.
export const frames = async (page, n = 2) => {
  await page.bringToFront();
  await page.evaluate(async (count) => {
    for (let i = 0; i < count; i++) await new Promise((r) => requestAnimationFrame(r));
  }, n);
};

export async function shot(page, name) {
  await mkdir(OUT, { recursive: true });
  await frames(page);
  await page.screenshot({ path: join(OUT, `${name}.png`) });
}

/** Clicks the first element of `selector` whose text matches `text` (exact, trimmed). */
export async function clickByText(page, selector, text) {
  const handle = await page.waitForFunction(
    (sel, t) => [...document.querySelectorAll(sel)].find((e) => e.textContent.replace(/\s+/g, ' ').trim() === t && e.checkVisibility()),
    {},
    selector,
    text,
  );
  await handle.asElement().click();
}

export const bodyText = (page) => page.evaluate(() => document.body.innerText);
