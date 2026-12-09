// axe-core audit (WCAG 2.2 AA) of the main pages in light and dark: the demo's pages, again with sync on in the demo,
// then the real workspace's /configuracion with "Unirse a un grupo de cajas".
// Usage: npm run audit:axe   (start `npm run serve:dist -- 4300` first)
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { BASE, clickByText, frames, launch, newPage, waitForText } from './lib.mjs';

const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const PAGES = ['/', '/venta', '/configuracion', '/instalar', '/comprobantes', '/cajas', '/cajas/en-vivo', '/cierre'];
/** Audited again once sync is on in the demo: Cajas' state, and the live panel with "Caja 2 (simulada)". */
const SYNC_PAGES = ['/cajas', '/cajas/en-vivo'];
const axeSource = await readFile(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');

const run = await launch();
const failures = [];

/** Audits `path` in a new tab; `text` (when given) must show before the audit runs. */
async function audit(path, scheme, { label = path, text } = {}) {
  const page = await newPage(run.browser, { scheme });
  await page.goto(`${BASE}${path}`, { waitUntil: 'networkidle0' });
  await page.waitForSelector('main *', { timeout: 30000 });
  if (path === '/venta') await page.waitForSelector('app-quick-tiles button', { timeout: 30000 });
  if (path === '/comprobantes') await page.waitForFunction(() => !document.body.innerText.includes('Cargando'), { timeout: 30000 });
  if (text) await waitForText(page, text, 30000);
  await new Promise((r) => setTimeout(r, 800));
  await frames(page);
  await page.evaluate(axeSource);
  const { violations } = await page.evaluate((tags) => globalThis.axe.run(document, { runOnly: { type: 'tag', values: tags } }), TAGS);
  console.log(`${label} ${scheme}: ${violations.length} violating rule(s)`);
  for (const v of violations) {
    console.log(`  ${v.id} (${v.impact}): ${v.help}`);
    for (const n of v.nodes) console.log(`    ${n.target.flat(Infinity).join(' ')}\n      ${n.failureSummary?.split('\n').slice(0, 3).join(' | ')}`);
    failures.push(`${label} ${scheme} ${v.id}`);
  }
  await page.close();
}

try {
  // Enter the demo once: the workspace choice persists in the shared profile.
  const boot = await newPage(run.browser);
  await boot.goto(`${BASE}/`, { waitUntil: 'networkidle0' });
  await clickByText(boot, 'button', 'Probar la demo');
  await boot.waitForFunction(() => location.pathname === '/venta', { timeout: 60000 });
  await boot.waitForSelector('app-quick-tiles button', { timeout: 60000 });
  await boot.close();

  for (const scheme of ['light', 'dark']) {
    for (const path of PAGES) await audit(path, scheme);
  }

  // Sync on in the demo (the simulated register comes through the demo mailbox).
  const on = await newPage(run.browser);
  await on.goto(`${BASE}/cajas`, { waitUntil: 'networkidle0' });
  await on.waitForSelector('#sync-name');
  await on.type('#sync-name', 'Caja mostrador');
  await on.click('label[for="sync-create"]');
  await clickByText(on, 'button', 'Activar sincronización');
  // turnOn (its save, then the first cycle, which brings the simulated register) has resolved once focus moves to the
  // state card's heading. Text proves nothing here: the demo hint above the form already names «Caja 2 (simulada)».
  // Closing during that first cycle would not lose the turn-on; closing before the state card shows can.
  await on.waitForFunction(() => document.activeElement?.id === 'state-title', { timeout: 30000 });
  await on.close();
  for (const scheme of ['light', 'dark']) {
    for (const path of SYNC_PAGES) {
      const text = path === '/cajas/en-vivo' ? 'En línea, conexión directa · 8 ms' : undefined;
      await audit(path, scheme, { label: `${path} (sync on)`, text });
    }
  }

  // The real workspace, last (choosing it changes the profile's workspace). A fresh profile has no company there, so
  // /configuracion opens with "Unirse a un grupo de cajas".
  const real = await newPage(run.browser);
  await real.goto(`${BASE}/`, { waitUntil: 'networkidle0' });
  await clickByText(real, 'button', 'Usar con mi CUIT');
  await real.waitForFunction(() => location.pathname === '/configuracion', { timeout: 60000 });
  await waitForText(real, 'Unirse a un grupo de cajas', 30000);
  await real.close();
  for (const scheme of ['light', 'dark']) {
    await audit('/configuracion', scheme, { label: '/configuracion (real workspace, join card)', text: 'Unirse a un grupo de cajas' });
  }
} finally {
  await run.close();
}
if (failures.length) {
  console.error(`axe: ${failures.length} violation(s)`);
  process.exitCode = 1;
} else console.log('axe: clean');
