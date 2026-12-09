// Two-browser pairing test (spec 2026-12-08-pairing-connection-messages): PairingHost in Firefox, PairingJoiner in
// Chrome, real PeerLinks with the app's own RTC configuration, and the pairing room served by this script over HTTP
// (one origin for both browsers, no sync function). Two cases:
//   1. a normal pairing reaches the consent step on both sides;
//   2. Firefox with `media.peerconnection.ice.proxy_only` gathers no ICE candidate (the symptom of Firefox bug
//      2047344 on Linux without an IPv6 default route, which headless Firefox does not show by itself): the host must
//      end in `no_direct` and the joiner fail with `host_left`.
// Usage: npm run e2e:pairing   (PAIRING_PORT, default 4372; FIREFOX_PATH, CHROME_PATH)
// Prints only phases, error codes and room operations: never a key, the pairing code, an SDP or a candidate.
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import { transpileTree } from './ts-modules.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const PORT = Number(process.env.PAIRING_PORT ?? 4372);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const MODULES = {
  pairing: 'src/app/sync/live/pairing.ts',
  peerLink: 'src/app/sync/live/peer-link.ts',
  syncKeys: 'src/app/sync/sync-keys.ts',
  syncCrypto: 'src/app/sync/sync-crypto.ts',
  transportError: 'src/app/sync/transport-error.ts',
};
const HTML = '<!doctype html><html lang="es"><head><meta charset="utf-8"><title>pairing</title><link rel="icon" href="data:,"></head><body></body></html>';
const WATCHDOG_MS = 180_000;
const ROOM_DELAY_MS = 150;

/** The pairing room, as the sync function keeps it: one opening, both sides' signals, a 404 once closed. */
function createRoom() {
  const room = { open: false, signals: [], log: [] };
  return {
    room,
    async handle(op, url, body) {
      await new Promise((r) => setTimeout(r, ROOM_DELAY_MS));
      if (op === 'open') {
        room.open = true;
        room.signals = [];
        room.log.push('open');
        return [201, { expiresAt: new Date(Date.now() + 600_000).toISOString() }];
      }
      if (op === 'close') {
        room.log.push('close');
        const was = room.open;
        room.open = false;
        return was ? [200, {}] : [404, { error: 'not_found' }];
      }
      if (!room.open) return [404, { error: 'not_found' }];
      if (op === 'send') {
        const s = JSON.parse(body);
        room.signals.push({ id: `s${room.signals.length + 1}`, side: s.side, kind: s.kind, iv: s.iv, ct: s.ct, at: new Date().toISOString() });
        room.log.push(`${s.side} ${s.kind}`);
        return [201, {}];
      }
      if (op === 'poll') {
        const side = url.searchParams.get('side');
        const after = Number(url.searchParams.get('after') ?? '0');
        const page = room.signals.slice(after);
        return [200, { signals: page.filter((s) => s.side !== side), cursor: String(after + page.length), more: false }];
      }
      return [404, { error: 'not_found' }];
    },
  };
}

async function launch(kind, prefs = {}) {
  const userDataDir = await mkdtemp(join(tmpdir(), `facturador-pairing-${kind}-`));
  const browser = await puppeteer.launch(
    kind === 'firefox'
      ? { browser: 'firefox', executablePath: process.env.FIREFOX_PATH ?? '/usr/bin/firefox', headless: true, userDataDir, extraPrefsFirefox: prefs }
      : { executablePath: process.env.CHROME_PATH ?? '/usr/bin/google-chrome', headless: true, userDataDir, args: ['--no-first-run'] },
  );
  const page = await browser.newPage();
  page.on('pageerror', (e) => console.error(`  [${kind} pageerror] ${e.name}`));
  await page.goto(`${ORIGIN}/`);
  return { browser, page, close: async () => (await browser.close(), await rm(userDataDir, { recursive: true, force: true })) };
}

/** Runs in the host page: opens the room, waits for the end or the consent step, then cancels. Returns the phases. */
async function runHost(urls) {
  const [{ PairingHost }, { PeerLink }, { deriveSyncKeys }, { SyncTransportError }] = await Promise.all([urls.pairing, urls.peerLink, urls.syncKeys, urls.transportError].map((u) => import(u)));
  const call = async (op, body, query = '') => {
    const r = await fetch(`/room/${op}${query}`, { method: body === undefined ? 'GET' : 'POST', body: body === undefined ? undefined : JSON.stringify(body) });
    if (r.status === 404) throw new SyncTransportError('not_found', 'no room');
    return r.json();
  };
  const keys = await deriveSyncKeys(globalThis.group);
  const phases = [];
  const host = new PairingHost({
    room: {
      open: () => call('open', {}),
      close: () => call('close', {}),
      send: (kind, s) => call('send', { side: 'member', kind, iv: s.iv, ct: s.ct }),
      poll: (after) => call('poll', undefined, `?side=member&after=${after ?? 0}`),
    },
    roomId: keys.roomId,
    keys,
    groupKey: globalThis.group,
    linkFactory: (o) => new PeerLink(o),
    snapshot: async () => {
      throw new Error('no snapshot in this test');
    },
    fromName: 'Caja 1',
    pairing: { empresa: {}, environment: 'homo', knownRegisters: 1 },
    onPhase: (p) => phases.push(p),
  });
  await host.start();
  const t0 = Date.now();
  while (Date.now() - t0 < 60_000 && !['asking', 'failed', 'expired', 'no_direct', 'unreachable'].includes(phases.at(-1))) await new Promise((r) => setTimeout(r, 100));
  if (phases.at(-1) === 'asking') {
    await new Promise((r) => setTimeout(r, 1_000));
    await host.cancel();
  }
  return phases;
}

/** Runs in the joiner page: joins with the code; resolves with its phases and how it ended. */
async function runJoiner(urls, code) {
  const [{ PairingJoiner }, { PeerLink }, { deriveSyncKeys }, { keyFromPairingCode }, { SyncTransportError }] = await Promise.all(
    [urls.pairing, urls.peerLink, urls.syncKeys, urls.syncCrypto, urls.transportError].map((u) => import(u)),
  );
  const call = async (op, body, query = '') => {
    const r = await fetch(`/room/${op}${query}`, { method: body === undefined ? 'GET' : 'POST', body: body === undefined ? undefined : JSON.stringify(body) });
    if (r.status === 404) throw new SyncTransportError('not_found', 'no room');
    return r.json();
  };
  const group = await keyFromPairingCode(code);
  const keys = await deriveSyncKeys(group);
  const phases = [];
  const joiner = new PairingJoiner({
    room: {
      send: (kind, s) => call('send', { side: 'joiner', kind, iv: s.iv, ct: s.ct }),
      poll: (after) => call('poll', undefined, `?side=joiner&after=${after ?? 0}`),
    },
    roomId: keys.roomId,
    keys,
    groupKey: group,
    linkFactory: (o) => new PeerLink(o),
    onPhase: (p) => phases.push(p),
  });
  const outcome = await joiner.run().then(
    () => 'resolved',
    (e) => (e?.name === 'PairingError' ? e.code : e?.name ?? 'error'),
  );
  return { phases, outcome };
}

async function pairOnce(caseName, hostPrefs, urls) {
  const { room, handle } = createRoom();
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, ORIGIN);
    const path = url.pathname.slice(1);
    if (path === '') return void res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(HTML);
    if (modules.has(path)) return void res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' }).end(modules.get(path));
    if (path.startsWith('room/')) {
      let body = '';
      for await (const c of req) body += c;
      const [status, json] = await handle(path.slice(5), url, body);
      return void res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(json));
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
  const host = await launch('firefox', hostPrefs);
  const joiner = await launch('chrome');
  try {
    const code = await host.page.evaluate(async (u) => {
      const { generateGroupKey, pairingCode } = await import(u);
      globalThis.group = await generateGroupKey();
      return pairingCode(globalThis.group);
    }, urls.syncCrypto);
    const hostRun = host.page.evaluate(runHost, urls);
    await new Promise((r) => setTimeout(r, 1_500));
    const joinRun = joiner.page.evaluate(runJoiner, urls, code);
    const [hostPhases, join] = await Promise.all([hostRun, joinRun]);
    console.log(`  ${caseName}: host ${hostPhases.join(' → ')}; joiner ${join.phases.join(' → ')} → ${join.outcome}; room ${room.log.join(', ')}`);
    return { hostPhases, join };
  } finally {
    await host.close();
    await joiner.close();
    await new Promise((r) => server.close(r));
  }
}

const modules = await transpileTree(Object.values(MODULES), ROOT);
const urls = Object.fromEntries(Object.entries(MODULES).map(([k, p]) => [k, `/${p.replace(/\.ts$/, '.js')}`]));

const watchdog = setTimeout(() => {
  console.error('e2e:pairing: failed: timed out');
  process.exit(1);
}, WATCHDOG_MS);
watchdog.unref();
try {
  const normal = await pairOnce('Firefox host, Chrome joiner', {}, urls);
  assert.deepEqual(normal.hostPhases, ['waiting', 'asking', 'cancelled'], 'a normal pairing reaches the consent step on the host');
  assert.deepEqual(normal.join.phases, ['connecting', 'waiting_consent'], 'and on the joiner');

  const blocked = await pairOnce('Firefox host without ICE candidates', { 'media.peerconnection.ice.proxy_only': true }, urls);
  assert.deepEqual(blocked.hostPhases, ['waiting', 'no_direct'], 'a host that gathers no candidate ends in no_direct');
  assert.equal(blocked.join.outcome, 'host_left', 'and the joiner says the other register closed the pairing');
  console.log('e2e:pairing: passed');
} catch (e) {
  console.error(`e2e:pairing: failed: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
}
