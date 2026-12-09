// The app in English: a `?lang=en` link, then every page, a sale with its invoice, the debug drawer and sync in the
// demo, looking for Spanish left on screen (texts, labels, placeholders) and running axe on each; then back to Spanish.
// Usage: npm run e2e:english   (start `npm run serve:dist -- 4300` first)
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { en } from '../../src/app/core/i18n/en.ts';
import { BASE, clickByText, frames, launch, newPage, shot, waitForText } from './lib.mjs';

const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const PAGES = ['/venta', '/abiertas', '/comprobantes', '/productos', '/clientes', '/cierre', '/cajas', '/cajas/en-vivo', '/configuracion', '/instalar'];
const axeSource = await readFile(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');

/** Words that Spanish text of any length has and English does not. */
const SPANISH =
  /(^|[^\p{L}])(el|la|los|las|de|del|que|con|para|por|una?|en|y|al|se|su|tu|ya|sin|este|esta|ese|esa|todavía|caja|cajas|venta|factura|comprobantes?|cliente|producto|\p{L}{3,}ad[oa]s?|guardar|cerrar|buscar|entorno|ninguna?|todos)(?=[^\p{L}]|$)|[áéíóúñ¿¡]/iu;
/** Spanish on purpose: the sample business's data, the CSV's own words, AFIP's screens («…») and its answers. */
const DATA = [/«[^»]*»/gu, /codigo,descripcion,precio,iva/g, /exento|no_gravado/g, /Caja 2 \(simulada\)/g, /responsable inscripto/gi, /FE[A-Z]\w+/g, /Español|Cambiar a español/g];
/** Elements whose content is data, not the app's words. */
const DATA_ELEMENTS = 'app-lang-toggle, .soap, pre, code, option:not([value=""])';

const run = await launch();
const problems = [];
/** The app's own Spanish texts: none shows as it is, whatever its words. */
const sources = new Set(Object.entries(en).filter(([es, text]) => es !== text).map(([es]) => es.split('@@', 1)[0].trim()));
for (const text of Object.values(en)) sources.delete(text.trim());

async function scan(page, label) {
  const texts = await page.evaluate((skip) => {
    const out = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const e = n.parentElement;
      if (n.data.trim() && !e.closest(`script, style, ${skip}`)) out.push(n.data.replace(/\s+/g, ' ').trim());
    }
    for (const e of document.querySelectorAll('[aria-label], [title], [placeholder], [data-label], [alt]')) {
      if (e.closest(skip)) continue;
      for (const a of ['aria-label', 'title', 'placeholder', 'data-label', 'alt']) if (e.getAttribute(a)) out.push(e.getAttribute(a));
    }
    return [...new Set(out)];
  }, DATA_ELEMENTS);
  for (const t of texts) {
    if (sources.has(t)) problems.push(`${label}: ${t}`);
    let rest = t;
    for (const d of DATA) rest = rest.replace(d, '');
    for (const s of sampleTexts) rest = rest.replaceAll(s, '');
    if (SPANISH.test(rest)) problems.push(`${label}: ${t}`);
  }
}

async function axe(page, label) {
  await page.evaluate(axeSource);
  const { violations } = await page.evaluate((tags) => globalThis.axe.run(document, { runOnly: { type: 'tag', values: tags } }), TAGS);
  for (const v of violations) problems.push(`${label}: axe ${v.id}: ${v.nodes.map((n) => n.target.flat(Infinity).join(' ')).join(', ')}`);
}

async function check(page, label) {
  await new Promise((r) => setTimeout(r, 500));
  await frames(page);
  await scan(page, label);
  await axe(page, label);
  // The bar and the page fit the window, narrow or wide.
  for (const width of [360, 768, 1280]) {
    await page.setViewport({ width, height: 860 });
    await frames(page);
    const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    if (over > 0) problems.push(`${label}: ${over}px wider than a ${width}px window`);
    await shot(page, `en-${label.replace(/\W+/g, '-')}-${width}`);
  }
  console.log('checked', label);
}

/** What the sample business holds, read from its source: its names are data in either language. */
const seed = (await readFile(new URL('../../src/app/data/seed-demo.ts', import.meta.url), 'utf8')) + (await readFile(new URL('../../src/app/sync/demo-register.ts', import.meta.url), 'utf8'));
const sampleTexts = [...seed.matchAll(/'((?:[^'\\\n]|\\.)+)'/g)].map((m) => m[1]).filter((s) => s.length > 3).sort((a, b) => b.length - a.length);

try {
  const page = await newPage(run.browser);
  await page.goto(`${BASE}/?lang=en`, { waitUntil: 'networkidle0' });
  assert.equal(await page.evaluate(() => document.documentElement.lang), 'en');
  assert.equal(await page.evaluate(() => location.search), '', 'the link leaves the address');
  await check(page, 'landing');
  await clickByText(page, 'button', 'Try the demo');
  await page.waitForFunction(() => location.pathname === '/venta', { timeout: 60000 });
  await page.waitForSelector('app-quick-tiles button', { timeout: 60000 });

  // A sale, its invoice, and what the debug drawer says about it.
  await page.keyboard.press('F9');
  await page.waitForFunction(() => document.activeElement?.id === 'search');
  await page.keyboard.type('2*7790001');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelectorAll('app-ticket-preview tbody tr').length > 0);
  await check(page, 'sale');
  await page.keyboard.press('F2');
  await page.waitForSelector('dialog#checkout[open]');
  await check(page, 'checkout');
  await page.click('label[for="pay-efectivo"]');
  await page.click('#checkout-submit');
  await waitForText(page, /CAE\s*\n?\s*\d{14}/, 20000);
  await check(page, 'invoiced');
  await page.click('#checkout-new');
  await page.waitForFunction(() => !document.querySelector('dialog#checkout[open]'));
  await page.click('app-top-bar .switch input');
  await page.waitForSelector('app-debug-drawer table tbody tr');
  await page.click('app-debug-drawer table tbody tr button, app-debug-drawer table tbody tr');
  await check(page, 'debug drawer');
  await page.click('app-top-bar .switch input');

  for (const path of PAGES) {
    await page.goto(`${BASE}${path}`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('main *');
    await check(page, path);
  }

  // Sync on in the demo, then the pages it changes.
  await page.goto(`${BASE}/cajas`, { waitUntil: 'networkidle0' });
  await page.waitForSelector('#sync-name');
  await page.type('#sync-name', 'Front counter');
  await page.click('label[for="sync-create"]');
  await clickByText(page, 'button', 'Turn on sync');
  await page.waitForFunction(() => document.activeElement?.id === 'state-title', { timeout: 30000 });
  await check(page, '/cajas (sync on)');
  await page.goto(`${BASE}/cajas/en-vivo`, { waitUntil: 'networkidle0' });
  await waitForText(page, 'Online, direct connection · 8 ms', 30000);
  await check(page, '/cajas/en-vivo (sync on)');
  await page.goto(`${BASE}/comprobantes`, { waitUntil: 'networkidle0' });
  await page.waitForSelector('main table tbody tr');
  await check(page, '/comprobantes (with invoices)');
  await page.goto(`${BASE}/cierre`, { waitUntil: 'networkidle0' });
  await check(page, '/cierre (with invoices)');

  // The real workspace's setup, empty.
  await page.goto(`${BASE}/`, { waitUntil: 'networkidle0' });
  await clickByText(page, 'button', 'Use it with my CUIT');
  await page.waitForFunction(() => location.pathname === '/configuracion', { timeout: 60000 });
  await waitForText(page, 'Join a group of registers', 30000);
  await check(page, '/configuracion (real workspace)');

  // The button changes everything on screen at once, and the next visit starts with it.
  await page.click('app-lang-toggle button');
  await waitForText(page, 'Unirse a un grupo de cajas', 10000);
  assert.equal(await page.evaluate(() => document.documentElement.lang), 'es-AR');
  assert.equal(await page.evaluate(() => document.activeElement?.closest('app-lang-toggle') !== null), true, 'focus stays on the button');
  await page.reload({ waitUntil: 'networkidle0' });
  await waitForText(page, 'Unirse a un grupo de cajas', 30000);
} finally {
  await run.close();
}
if (problems.length) {
  console.error(`english: ${problems.length} problem(s)\n${[...new Set(problems)].join('\n')}`);
  process.exitCode = 1;
} else console.log('english: clean');
