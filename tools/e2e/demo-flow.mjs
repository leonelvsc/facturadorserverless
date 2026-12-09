// End-to-end demo flow against the production build served on BASE_URL (default :4300).
// Usage: npm run e2e   (start `npm run serve:dist -- 4300` first)
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { BASE, bodyText, clickByText, frames, launch, newPage, shot, waitForText } from './lib.mjs';

const axeSource = await readFile(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');

const norm = (s) => s.replace(/\u2011/g, '-').replace(/[\u00a0\u202f]/g, ' ').replace(/\s+/g, ' ');
const run = await launch();
let current = null;
let step = 'start';
const pages = [];

async function track(page) {
  pages.push(page);
  return page;
}
async function noErrorBanner(page, label) {
  const alerts = await page.$$eval('[role="alert"]', (els) => els.filter((e) => e.checkVisibility() && e.textContent.trim()).map((e) => e.textContent.trim()));
  assert.deepEqual(alerts, [], `${label}: error banner visible`);
}
async function searchAdd(page, query) {
  await page.bringToFront();
  const before = await page.$$eval('app-ticket-preview tbody tr', (r) => r.length);
  await page.keyboard.press('F9');
  await page.waitForFunction(() => document.activeElement?.id === 'search');
  await page.keyboard.type(query);
  await page.keyboard.press('Enter');
  await page.waitForFunction((n) => document.querySelectorAll('app-ticket-preview tbody tr').length > n, {}, before);
  await frames(page);
}
async function invoice(page, label) {
  await page.bringToFront();
  await page.keyboard.press('F2');
  await page.waitForSelector('dialog#checkout[open]');
  await page.click('label[for="pay-efectivo"]');
  await page.waitForSelector('#checkout-submit');
  await page.click('#checkout-submit');
  await waitForText(page, /CAE\s*\n?\s*\d{14}/, 20000);
  await frames(page);
  await shot(page, label);
  return norm(await bodyText(page));
}

try {
  const page1 = await track(await newPage(run.browser));
  current = page1;

  step = '1 landing -> demo'; console.log('step', step);
  await page1.goto(`${BASE}/`, { waitUntil: 'networkidle0' });
  await clickByText(page1, 'button', 'Probar la demo');
  await page1.waitForFunction(() => location.pathname === '/venta', { timeout: 60000 });
  await page1.waitForSelector('app-quick-tiles button', { timeout: 60000 });
  await shot(page1, '01-venta');

  step = '2 add items'; console.log('step', step);
  await searchAdd(page1, '2*7790001');
  await searchAdd(page1, '7790204');
  await searchAdd(page1, '7790118');

  step = '3 ticket'; console.log('step', step);
  const ticket = norm(await page1.$eval('app-ticket-preview', (e) => e.innerText));
  assert.match(ticket, /\bB\b/, 'letter B');
  assert.ok(ticket.includes('Cód. 06'), 'Cód. 06');
  assert.ok(ticket.includes('$ 50.550,00'), `total $ 50.550,00 in: ${ticket}`);
  await shot(page1, '02-ticket');

  step = '4 invoice'; console.log('step', step);
  let text = await invoice(page1, '03-factura');
  assert.ok(text.includes('0003-00000001'), 'number 0003-00000001');
  assert.match(text, /\b\d{14}\b/, 'CAE');
  await page1.keyboard.press('Escape');
  await page1.click('#checkout-new').catch(() => {});
  await page1.waitForFunction(() => !document.querySelector('dialog#checkout[open]'));

  // The caja: close it from the sale screen, then see what stayed in the till on /cierre.
  step = '4b caja'; console.log('step', step);
  const cents = (t) => Math.round(Number(norm(t).replace(/[^\d,-]/g, '').replace(',', '.')) * 100);
  const figure = (selector, label) =>
    page1.evaluate(
      (sel, l) => {
        const dt = [...document.querySelectorAll(`${sel} dt`)].find((d) => d.textContent.replace(/\s+/g, ' ').trim() === l);
        return dt?.nextElementSibling?.textContent ?? null;
      },
      selector,
      label,
    );
  await clickByText(page1, 'button', 'Cerrar caja');
  await page1.waitForSelector('dialog[open] #close-caja-retirado');
  // The dialog fades in (when motion is allowed): audit it once the transition is over, not half transparent.
  await page1.waitForFunction(() => document.querySelector('dialog[open]')?.getAnimations().length === 0);
  await frames(page1);
  const enCaja = cents(await figure('dialog[open]', 'Efectivo en caja'));
  const retiro = enCaja >= 10000 ? enCaja - 10000 : 0;
  const rest = enCaja - retiro;
  assert.ok(enCaja >= 10000, `the invoice left efectivo in the caja (${enCaja})`);
  await page1.type('#close-caja-retirado', (retiro / 100).toFixed(2).replace('.', ','));
  await frames(page1);
  assert.equal(cents(await figure('dialog[open]', 'Queda para la próxima caja')), rest, 'the dialog shows what stays');
  await page1.evaluate(axeSource);
  for (const scheme of ['light', 'dark']) {
    await page1.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: scheme }]);
    await frames(page1);
    const { violations } = await page1.evaluate(() =>
      globalThis.axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] } }),
    );
    assert.deepEqual(violations.map((v) => v.id), [], `axe on the closing dialog (${scheme})`);
  }
  await page1.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);
  await shot(page1, '04b-cerrar-caja');
  await clickByText(page1, 'dialog[open] button[type="submit"]', 'Cerrar caja');
  await waitForText(page1, 'Caja cerrada: cierre nº 1.');
  await page1.waitForFunction(() => !document.querySelector('dialog[open]'));
  await clickByText(page1, 'a', 'Caja abierta');
  await page1.waitForFunction(() => location.pathname === '/cierre');
  await waitForText(page1, 'Efectivo del cierre anterior');
  assert.equal(cents(await figure('main', 'Efectivo del cierre anterior')), rest, 'the rest opens the next caja');
  assert.equal((await page1.$$('.cierres tbody tr')).length, 1, 'one row in Cierres anteriores');
  await noErrorBanner(page1, 'cierre');
  await shot(page1, '04c-cierre');

  step = '5 debug drawer'; console.log('step', step);
  await page1.click('input[role="switch"]');
  await page1.waitForSelector('app-debug-drawer table tbody tr');
  const ops = await page1.$$eval('app-debug-drawer td.mono', (els) => els.map((e) => e.textContent.trim()));
  for (const op of ['loginCms', 'FECompUltimoAutorizado', 'FECAESolicitar']) assert.ok(ops.includes(op), `${op} in ${ops}`);
  await page1.evaluate(() => {
    const row = [...document.querySelectorAll('app-debug-drawer tbody tr')].find((r) => r.querySelector('td.mono')?.textContent.trim() === 'loginCms');
    row.querySelector('button').click();
  });
  await clickByText(page1, 'app-debug-drawer [role="tab"]', 'CMS decodificado');
  await waitForText(page1, 'SHA-256');
  await shot(page1, '04-debug-cms');

  // The relay certificate gate: every request carries the X-Relay-* headers, signed with the workspace key.
  await page1.evaluate(() => {
    const row = [...document.querySelectorAll('app-debug-drawer tbody tr')].find((r) => r.querySelector('td.mono')?.textContent.trim() === 'FECAESolicitar');
    row.querySelector('button').click();
  });
  await clickByText(page1, 'app-debug-drawer [role="tab"]', 'Firma del relay');
  await waitForText(page1, 'facturador-relay-v2');
  const relayPanel = await page1.$eval('app-debug-drawer [role="tabpanel"]', (e) => e.innerText);
  for (const h of ['X-Relay-Cert: ', 'X-Relay-Time: ', 'X-Relay-Signature: ']) assert.ok(relayPanel.includes(h), `${h} in the relay tab`);
  assert.match(relayPanel, /facturador-relay-v2\s+wsfe-homo\s+"http:\/\/ar\.gov\.afip\.dif\.FEV1\/FECAESolicitar"\s+\d{13}\s+[0-9a-f]{64}/, 'signed text');
  await shot(page1, '05-debug-relay');
  await page1.evaluate(axeSource);
  for (const scheme of ['light', 'dark']) {
    await page1.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: scheme }]);
    await frames(page1);
    const { violations } = await page1.evaluate(() =>
      globalThis.axe.run('app-debug-drawer', { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] } }),
    );
    assert.deepEqual(violations.map((v) => v.id), [], `axe on the relay tab (${scheme})`);
  }
  await page1.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);
  await page1.click('input[role="switch"]'); // close the drawer

  // Multi-register sync in the demo: the simulated "Caja 2 (simulada)" comes through the real decrypt-and-apply path.
  step = '5b cajas'; console.log('step', step);
  await page1.goto(`${BASE}/cajas`, { waitUntil: 'networkidle0' });
  await page1.waitForSelector('#sync-name');
  await page1.type('#sync-name', 'Caja mostrador');
  // Nothing is preselected between creating a group and joining one.
  assert.deepEqual(await page1.$$eval('input[type="radio"]', (r) => r.map((x) => x.checked)), [false, false], 'no choice preselected');
  await page1.click('label[for="sync-create"]');
  await clickByText(page1, 'button', 'Activar sincronización');
  await waitForText(page1, 'Caja 2 (simulada)', 20000);
  await page1.waitForFunction(() => document.activeElement?.id === 'state-title');
  let cajas = norm(await bodyText(page1));
  assert.ok(cajas.includes('Caja mostrador'), 'this register listed');
  assert.ok(cajas.includes('0004'), 'the simulated register has punto de venta 0004');
  assert.ok(!/[0-9A-Z]{5}-[0-9A-Z]{5}-[0-9A-Z]{5}/.test(cajas), 'pairing code hidden until asked for');
  await clickByText(page1, 'button', 'Mostrar código');
  await waitForText(page1, /[0-9A-Z]{5}(-[0-9A-Z]{1,5}){6}/);
  await noErrorBanner(page1, 'cajas');
  await shot(page1, '05b-cajas');
  await page1.evaluate(axeSource);
  for (const scheme of ['light', 'dark']) {
    await page1.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: scheme }]);
    await frames(page1);
    const { violations } = await page1.evaluate(() =>
      globalThis.axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] } }),
    );
    assert.deepEqual(violations.map((v) => v.id), [], `axe on Cajas (${scheme})`);
  }
  await page1.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);

  step = '5c history shows the other register'; console.log('step', step);
  await page1.goto(`${BASE}/comprobantes`, { waitUntil: 'networkidle0' });
  await waitForText(page1, 'Caja 2 (simulada)');
  cajas = norm(await bodyText(page1));
  for (const n of ['0003-00000001', '0004-00000001', '0004-00000002']) assert.ok(cajas.includes(n), `${n} in the history`);
  assert.ok(cajas.includes('Esta caja'), '"Esta caja" for this register');
  // Another register's invoices: no AFIP action and no PDF (their sale lines stay in that register), only details.
  const foreignActions = await page1.$$eval('tbody tr', (rows) =>
    rows
      .filter((r) => r.querySelector('td[data-label="Caja"]')?.textContent.trim() === 'Caja 2 (simulada)')
      .map((r) =>
        [...r.querySelectorAll('button')].map((b) => {
          const copy = b.cloneNode(true);
          copy.querySelectorAll('.visually-hidden').forEach((s) => s.remove());
          return copy.textContent.replace(/\s+/g, ' ').trim();
        }),
      ),
  );
  assert.deepEqual(foreignActions, [['Ver detalle'], ['Ver detalle'], ['Ver detalle']], "another register's invoices offer only details");
  await shot(page1, '05c-comprobantes-cajas');

  // The live panel, linked from Cajas only: the simulated register is online, with its simulated status.
  step = '5c2 cajas en vivo'; console.log('step', step);
  await page1.goto(`${BASE}/cajas`, { waitUntil: 'networkidle0' });
  // The group's fingerprint, the same on every register of the group.
  await waitForText(page1, /Huella del grupo\s+[0-9A-F]{4}-[0-9A-F]{4}/);
  await clickByText(page1, 'a', 'Ver cajas en vivo');
  await page1.waitForFunction(() => location.pathname === '/cajas/en-vivo');
  await waitForText(page1, 'En línea, conexión directa · 8 ms', 20000);
  // This register's own status is read every 5 seconds, so after a page load it can come after the simulated one's.
  await page1.waitForFunction(
    () => [...document.querySelectorAll('ul.registers > li:first-child dt')].some((dt) => dt.textContent.trim() === 'Entorno'),
    { timeout: 20000 },
  );
  const live = await page1.$$eval('ul.registers > li', (lis) =>
    lis.map((li) => ({
      title: li.querySelector('h2')?.textContent.trim(),
      badges: [...li.querySelectorAll('.badge')].map((b) => b.textContent.trim()),
      state: li.querySelector('.state')?.textContent.trim() ?? null,
      facts: Object.fromEntries([...li.querySelectorAll('dt')].map((dt) => [dt.textContent.trim(), dt.nextElementSibling?.textContent.trim()])),
    })),
  );
  assert.deepEqual(live.map((c) => [c.title, c.badges, c.state]), [
    ['Caja mostrador', ['Esta caja'], null],
    ['Caja 2 (simulada)', ['simulada'], 'En línea, conexión directa · 8 ms'],
  ], 'one card per register, this one first');
  assert.equal(live[1].facts['Comprobantes en la caja abierta'], '3', 'the simulated caja holds its three invoices');
  assert.match(norm(live[1].facts['Último comprobante'] ?? ''), /^0004-00000002, /, 'its last invoice');
  assert.equal(live[1].facts['Entorno'], 'Demo: AFIP simulado');
  assert.equal(live[0].facts['Entorno'], 'Demo: AFIP simulado', "this register's own status");
  // No top-bar entry of its own: "Cajas" stays current.
  assert.deepEqual(await page1.$$eval('#site-menu a[aria-current="page"]', (as) => as.map((a) => a.getAttribute('href'))), ['/cajas']);
  assert.equal(await page1.$$eval('ul.registers [aria-live], ul.registers button', (els) => els.length), 0, 'a read-only list, no live region');
  await noErrorBanner(page1, 'live panel');
  await shot(page1, '05e-cajas-en-vivo');
  for (const scheme of ['light', 'dark']) {
    await page1.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: scheme }]);
    await frames(page1);
    await page1.evaluate(axeSource);
    const { violations } = await page1.evaluate(() =>
      globalThis.axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] } }),
    );
    assert.deepEqual(violations.map((v) => v.id), [], `axe on the live panel (${scheme})`);
  }
  await page1.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);

  step = '5d turn sync off'; console.log('step', step);
  await page1.goto(`${BASE}/cajas`, { waitUntil: 'networkidle0' });
  await clickByText(page1, 'button', 'Desactivar sincronización en esta caja');
  await page1.waitForSelector('dialog[open] #off-dialog-title');
  // The dialog fades in (when motion is allowed): audit it once the transition is over, not half transparent.
  await page1.waitForFunction(() => document.querySelector('dialog[open]')?.getAnimations().length === 0);
  await frames(page1);
  const consequences = norm(await page1.$eval('#off-dialog-desc', (e) => e.textContent));
  assert.ok(consequences.includes('se quedan en esta caja'), 'the confirmation says what stays');
  assert.ok(consequences.includes('clave del grupo'), 'the confirmation says the group key goes');
  await page1.evaluate(axeSource);
  for (const scheme of ['light', 'dark']) {
    await page1.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: scheme }]);
    await frames(page1);
    const { violations } = await page1.evaluate(() =>
      globalThis.axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] } }),
    );
    assert.deepEqual(violations.map((v) => v.id), [], `axe on the turn-off confirmation (${scheme})`);
  }
  await page1.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);
  await shot(page1, '05d-desactivar');
  await clickByText(page1, 'dialog[open] button', 'Desactivar');
  await page1.waitForFunction(() => document.activeElement?.id === 'on-title', { timeout: 20000 });
  await waitForText(page1, 'La sincronización quedó desactivada en esta caja.');
  assert.deepEqual(await page1.$$eval('input[type="radio"]', (r) => r.map((x) => x.checked)), [false, false], 'turn on again: no choice preselected');
  await noErrorBanner(page1, 'cajas off');
  // What arrived from the other register stays, still read-only.
  await page1.goto(`${BASE}/comprobantes`, { waitUntil: 'networkidle0' });
  await waitForText(page1, 'Punto de venta 0004');
  cajas = norm(await bodyText(page1));
  for (const n of ['0004-00000001', '0004-00000002']) assert.ok(cajas.includes(n), `${n} still in the history`);
  const copyActions = await page1.$$eval('tbody tr', (rows) =>
    rows
      .filter((r) => r.querySelector('td[data-label="Caja"]')?.textContent.trim() === 'Punto de venta 0004')
      .map((r) => [...r.querySelectorAll('button')].length),
  );
  assert.deepEqual(copyActions, [1, 1, 1], 'copies keep only "Ver detalle" after sync is off');

  step = '6 durability'; console.log('step', step);
  await page1.goto(`${BASE}/productos`, { waitUntil: 'networkidle0' });
  await clickByText(page1, 'button', 'Nuevo producto');
  await page1.waitForSelector('dialog[open] #pe-code');
  await page1.type('#pe-code', 'DUR-1');
  await page1.type('#pe-desc', 'Prueba durabilidad');
  await page1.type('#pe-price', '1234,50');
  await clickByText(page1, 'dialog[open] button', 'Guardar');
  await waitForText(page1, 'guardado');
  await page1.reload({ waitUntil: 'networkidle0' });
  await waitForText(page1, 'Prueba durabilidad');
  await shot(page1, '05-durabilidad');

  step = '7 two tabs'; console.log('step', step);
  const page2 = await track(await newPage(run.browser));
  current = page2;
  await page2.goto(`${BASE}/comprobantes`, { waitUntil: 'networkidle0' });
  await waitForText(page2, '0003-00000001');
  await noErrorBanner(page2, 'page 2');
  current = page1;
  step = '7b page 1 second sale';
  await page1.goto(`${BASE}/venta`, { waitUntil: 'networkidle0' });
  await page1.waitForSelector('app-quick-tiles button', { timeout: 30000 });
  await searchAdd(page1, '7790204');
  text = await invoice(page1, '06-segunda-factura');
  assert.ok(text.includes('0003-00000002'), 'number 0003-00000002');
  current = page2;
  step = '7c page 2 reload';
  await page2.bringToFront();
  await page2.reload({ waitUntil: 'networkidle0' });
  await waitForText(page2, '0003-00000002');
  await waitForText(page2, '0003-00000001');
  await noErrorBanner(page2, 'page 2 after reload');
  await noErrorBanner(page1, 'page 1');
  await shot(page2, '07-comprobantes-tab2');

  // The /venta top bar fits a phone and a 900 px window: no sideways scroll, "Menú" and the search in view, and the
  // caja buttons never narrower than their text. One tab, resized: a tab opened after another one closed can hang at
  // start (an issue of its own, also before the caja), so this step opens one and closes it last.
  step = '8 top bar widths'; console.log('step', step);
  const narrow = await newPage(run.browser, { width: 360, height: 800 });
  current = narrow;
  await narrow.goto(`${BASE}/venta`, { waitUntil: 'networkidle0' });
  await narrow.waitForSelector('app-quick-tiles button', { timeout: 30000 });
  for (const width of [360, 900]) {
    await narrow.setViewport({ width, height: 800 });
    await frames(narrow, 3);
    const m = await narrow.evaluate(() => {
      const inView = (el) => {
        const b = el?.getBoundingClientRect();
        return !!b && b.width > 0 && b.left >= 0 && b.top >= 0 && b.right <= innerWidth && b.bottom <= innerHeight;
      };
      const byText = (sel, t) => [...document.querySelectorAll(sel)].find((e) => e.textContent.replace(/\s+/g, ' ').trim() === t);
      return {
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth,
        menu: inView(byText('.top button', 'Menú')),
        search: inView(document.querySelector('.top .search')),
        pills: ['Caja abierta', 'Cerrar caja'].map((t) => {
          const p = byText('.top .pill', t);
          return { t, whole: !!p && p.scrollWidth <= p.clientWidth, inView: inView(p) };
        }),
      };
    });
    assert.ok(m.scrollWidth <= m.innerWidth, `${width} px: no sideways scroll (scrollWidth ${m.scrollWidth} > ${m.innerWidth})`);
    assert.ok(m.menu, `${width} px: "Menú" fully in view`);
    assert.ok(await narrow.$eval('app-theme-toggle button', (b) => b.checkVisibility()), `${width} px: the theme button shows`);
    assert.ok(m.search, `${width} px: the search fully in view`);
    for (const p of m.pills) {
      assert.ok(p.whole, `${width} px: "${p.t}" shows its whole text`);
      assert.ok(p.inView, `${width} px: "${p.t}" fully in view`);
    }
    await shot(narrow, `08-venta-${width}`);
  }
  await narrow.close();
  current = page1;

  // The theme toggle, with the system light: dark is pinned and survives a reload (the inline script in index.html runs
  // under the CSP), axe passes, and the next toggle goes back to the system and forgets the choice.
  step = '8b theme'; console.log('step', step);
  const themed = await newPage(run.browser, { scheme: 'light' });
  current = themed;
  const cspErrors = [];
  themed.on('console', (m) => /Content Security Policy/.test(m.text()) && cspErrors.push(m.text()));
  await themed.goto(`${BASE}/comprobantes`, { waitUntil: 'networkidle0' });
  await themed.waitForSelector('app-theme-toggle button');
  const looks = () =>
    themed.evaluate(() => ({
      meta: document.querySelector('meta[name="color-scheme"]').content,
      stored: localStorage.getItem('fac.color-scheme'),
      paper: getComputedStyle(document.body).backgroundColor,
      label: [...document.querySelectorAll("app-theme-toggle span")].find((s) => getComputedStyle(s).display !== "none")?.textContent.trim(),
    }));
  assert.deepEqual(await looks(), { meta: 'light dark', stored: null, paper: 'rgb(238, 241, 244)', label: 'Cambiar al tema oscuro' });
  await themed.click('app-theme-toggle button');
  await themed.waitForFunction(() => getComputedStyle(document.body).backgroundColor === 'rgb(15, 23, 36)');
  await themed.reload({ waitUntil: 'networkidle0' });
  await themed.waitForSelector('app-theme-toggle button');
  assert.deepEqual(await looks(), { meta: 'dark', stored: 'dark', paper: 'rgb(15, 23, 36)', label: 'Cambiar al tema claro' });
  assert.deepEqual(cspErrors, [], 'the inline theme script runs under the CSP');
  await themed.evaluate(axeSource);
  const { violations } = await themed.evaluate(() => globalThis.axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'] } }));
  assert.deepEqual(violations.map((v) => v.id), [], 'axe passes with dark pinned over a light system');
  await shot(themed, '08b-theme-dark');
  await themed.click('app-theme-toggle button');
  await themed.waitForFunction(() => getComputedStyle(document.body).backgroundColor === 'rgb(238, 241, 244)');
  assert.deepEqual(await looks(), { meta: 'light dark', stored: null, paper: 'rgb(238, 241, 244)', label: 'Cambiar al tema oscuro' });
  await themed.close();
  current = page1;

  // Durability: once the page shows sync on (turnOn's save resolved, the state card replaced the form), closing the tab
  // during its first cycle loses nothing. One tab of the workspace, so the closing tab is the database leader; sync is
  // off since step 5d, so this turns it on again (a new group).
  step = '9 sync stays on after closing the tab mid-cycle'; console.log('step', step);
  await page2.close();
  await page1.close();
  const onTab = await newPage(run.browser);
  current = onTab;
  await onTab.goto(`${BASE}/cajas`, { waitUntil: 'networkidle0' });
  await onTab.waitForSelector('#sync-name');
  await onTab.type('#sync-name', 'Caja mostrador');
  await onTab.click('label[for="sync-create"]');
  await clickByText(onTab, 'button', 'Activar sincronización');
  await onTab.waitForFunction(() => !document.querySelector('#sync-name') && document.querySelector('#state-title'), { timeout: 30000 });
  await onTab.close();
  const fresh = await newPage(run.browser);
  current = fresh;
  await fresh.goto(`${BASE}/cajas`, { waitUntil: 'networkidle0' });
  await fresh.waitForSelector('#state-title', { timeout: 30000 });
  assert.equal(await fresh.$('#sync-name'), null, 'sync is still on after closing the tab during its first cycle');
  // The fresh tab runs the cycle: the simulated register is listed (in the table, not the turn-on hint).
  await fresh.waitForFunction(
    () => [...document.querySelectorAll('tbody th')].some((th) => th.textContent.includes('Caja 2 (simulada)')),
    { timeout: 30000 },
  );
  await noErrorBanner(fresh, 'cajas after closing the tab');
  await fresh.close();
  current = null;

  console.log('e2e: all steps passed');
} catch (error) {
  console.error(`e2e FAILED at step "${step}": ${error.message}`);
  try {
    if (current) console.error(await current.evaluate(async () => JSON.stringify({ url: location.href, html: document.body.innerHTML.slice(0, 400), locks: await navigator.locks.query() })));
  } catch (e) { console.error('diag failed', e.message); }
  try {
    if (current) await shot(current, `FAIL-${step.replace(/\W+/g, '-')}`);
  } catch {}
  process.exitCode = 1;
} finally {
  await run.close();
}
