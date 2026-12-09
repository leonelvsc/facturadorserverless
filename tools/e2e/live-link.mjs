// WebRTC browser test of the live link (Task 6): two real RTCPeerConnections in one Chrome page connect through a
// MemorySignalHub and exchange a bundle over PeerLink (framing, backpressure, per-connection key), with signed signals and
// events (the browser's own Ed25519).
// No server is needed: every request to BASE_URL (default http://localhost:4371, never lib.mjs's 4300) is answered here
// with the harness page or a transpiled live module, and every other request is aborted.
// Usage: npm run e2e:live
// Prints only counts, sizes, states and times: never a key, an SDP, an ICE candidate or a message's content.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch } from './lib.mjs';
import { transpileTree } from './ts-modules.mjs';

const CASE = 'live-link: two real RTCPeerConnections connect over MemorySignalHub and exchange a bundle';
const BASE = new URL(process.env.BASE_URL ?? 'http://localhost:4371');
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const MODULES = {
  peerLink: 'src/app/sync/live/peer-link.ts',
  memorySignals: 'src/app/sync/live/memory-signals.ts',
  signalGuard: 'src/app/sync/live/signal-guard.ts',
  syncKeys: 'src/app/sync/sync-keys.ts',
  syncCrypto: 'src/app/sync/sync-crypto.ts',
  identity: 'src/app/sync/register-identity.ts',
};
const KIB = 1024;
const WATCHDOG_MS = 120_000;

const basePath = BASE.pathname.endsWith('/') ? BASE.pathname : `${BASE.pathname}/`;
const served = (path) => new URL(`${basePath}${path}`, BASE.origin).href;
const HARNESS_HTML = '<!doctype html><html lang="es"><head><meta charset="utf-8"><title>live-link</title><link rel="icon" href="data:,"></head><body></body></html>';

/** ts-modules.mjs must refuse what the browser could not load: a bare specifier, even type-only. */
async function checkTranspiler() {
  const dir = await mkdtemp(join(tmpdir(), 'facturador-ts-modules-'));
  try {
    await writeFile(join(dir, 'a.ts'), "import { b } from './sub/b';\nimport type { T } from './t';\nexport const a: T = b;\n");
    await mkdir(join(dir, 'sub'));
    await writeFile(join(dir, 'sub', 'b.ts'), 'export const b = 1;\n');
    await writeFile(join(dir, 't.ts'), "import type { Component } from '@angular/core';\nexport type T = number | Component;\n");
    await writeFile(join(dir, 'bare.ts'), "import { PGlite } from '@electric-sql/pglite';\nexport const p = PGlite;\n");
    await writeFile(join(dir, 'typed.ts'), "import type { Signal } from '@angular/core';\nexport type S = Signal<number>;\n");
    const tree = await transpileTree(['a.ts'], dir);
    assert.deepEqual([...tree.keys()].sort(), ['a.js', 'sub/b.js'], 'ts-modules follows runtime imports only');
    assert.match(tree.get('a.js'), /from '\.\/sub\/b\.js'/, 'ts-modules rewrites relative specifiers to .js');
    await assert.rejects(transpileTree(['bare.ts'], dir), /^Error: live modules must not import @electric-sql\/pglite/);
    await assert.rejects(transpileTree(['typed.ts'], dir), /^Error: live modules must not import @angular\/core/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Runs in the page. Builds two PeerLinks (A offers, B answers) whose signals go through one MemorySignalHub, sealed
 * with the group's signals key, then a few more for the failure cases (a malformed salt, the connect timeout, another
 * group's key), and returns what happened as counts, booleans, states and times.
 */
async function harness(urls) {
  const [
    { PeerLink },
    { MemorySignalHub },
    { openSignal, sealSignal },
    { bundleAadV2, deriveSyncKeys, signalAad },
    { decryptBundle, encryptBundle, generateGroupKey },
    { generateRegisterIdentity, signEvents, verifyEvents },
  ] = await Promise.all([urls.peerLink, urls.memorySignals, urls.signalGuard, urls.syncKeys, urls.syncCrypto, urls.identity].map((u) => import(u)));

  const ENV = 'homo';
  const CUIT = '20111111112';
  const identities = [await generateRegisterIdentity(), await generateRegisterIdentity()].sort((x, y) => (x.id < y.id ? -1 : 1));
  const [A, B] = identities.map((i) => i.id);
  const identityOf = (id) => identities.find((i) => i.id === id);
  const POLL_MS = 50;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  /** Milliseconds until `test()` holds, or null after `ms`. */
  const waitFor = async (test, ms) => {
    const t0 = performance.now();
    while (!test()) {
      if (performance.now() - t0 > ms) return null;
      await sleep(10);
    }
    return Math.round(performance.now() - t0);
  };
  const randomBase64 = (bytes) => {
    const b = new Uint8Array(bytes);
    for (let i = 0; i < bytes; i += 65_536) crypto.getRandomValues(b.subarray(i, Math.min(bytes, i + 65_536)));
    let s = '';
    for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
    return btoa(s);
  };
  const toLinkSignal = (body) =>
    body.kind === 'ice' ? { kind: 'ice', candidates: body.candidates } : { kind: body.kind, sdp: body.sdp, salt: body.salt };

  const result = { pollErrors: [], dropped: 0 };
  const groupKey = await generateGroupKey();
  const keys = await deriveSyncKeys(groupKey);
  const otherKeys = await deriveSyncKeys(await generateGroupKey());
  const hub = new MemorySignalHub();
  const transports = { [A]: hub.transport(), [B]: hub.transport() };
  const session = crypto.randomUUID();
  const scope = { env: ENV, cuit: CUIT };

  // The wrapped RTCPeerConnection records, per connection (A's first): the configuration, and addIceCandidate calls
  // with and without a remote description; createDataChannel's arguments and the channel each side ends up with; and
  // on the created channel the frames sent, the msgId of each run of frames, the highest bufferedAmount and the
  // bufferedamountlow events.
  const configs = [];
  const created = [];
  const announced = [];
  const createPeerConnection = (config) => {
    const rec = { iceServers: config.iceServers?.length ?? null, adds: 0, addsEarly: 0 };
    configs.push(rec);
    const pc = new RTCPeerConnection(config);
    const addIceCandidate = pc.addIceCandidate.bind(pc);
    pc.addIceCandidate = (c) => {
      rec.adds++;
      if (pc.remoteDescription === null) rec.addsEarly++;
      return addIceCandidate(c);
    };
    const createDataChannel = pc.createDataChannel.bind(pc);
    pc.createDataChannel = (label, init) => {
      const ch = createDataChannel(label, init);
      const sent = { label, init: init === undefined ? null : { ...init }, frames: 0, runs: [], maxBuffered: 0, lowEvents: 0 };
      const send = ch.send.bind(ch);
      ch.send = (data) => {
        send(data);
        sent.frames++;
        sent.maxBuffered = Math.max(sent.maxBuffered, ch.bufferedAmount);
        const msgId = new DataView(data.buffer, data.byteOffset, 4).getUint32(0);
        if (sent.runs.at(-1) !== msgId) sent.runs.push(msgId);
      };
      ch.addEventListener('bufferedamountlow', () => sent.lowEvents++);
      created.push(sent);
      announced.push({ side: 'created', label: ch.label, ordered: ch.ordered, reliable: ch.maxRetransmits === null && ch.maxPacketLifeTime === null });
      return ch;
    };
    pc.addEventListener('datachannel', (e) => {
      const ch = e.channel;
      announced.push({ side: 'received', label: ch.label, ordered: ch.ordered, reliable: ch.maxRetransmits === null && ch.maxPacketLifeTime === null });
    });
    return pc;
  };

  const sendSignal = (from, to) => async (s) => {
    const sealed = await sealSignal(keys.signals, signalAad(ENV, CUIT, from, to, s.kind), { ...s, session, at: Date.now() }, identityOf(from));
    await transports[from].send({ from, to, kind: s.kind, iv: sealed.iv, ct: sealed.ct });
  };
  const deps = { rtc: { iceServers: [] }, createPeerConnection };
  const a = new PeerLink({ role: 'offerer', selfId: A, peerId: B, session, scope, groupKey, sendSignal: sendSignal(A, B) }, deps);
  const b = new PeerLink({ role: 'answerer', selfId: B, peerId: A, session, scope, groupKey, sendSignal: sendSignal(B, A) }, deps);
  const states = { a: [], b: [] };
  const got = { a: [], b: [] };
  a.onState = (s) => states.a.push(s);
  b.onState = (s) => states.b.push(s);
  a.onMessage = (m) => got.a.push(m);
  b.onMessage = (m) => got.b.push(m);

  // B's poller holds A's offer back until A's first candidates have reached B, so B gets candidates before the
  // remote description and must hold them.
  let polling = true;
  let heldOffer = null;
  let offerWasHeld = false;
  const poll = async (self, link) => {
    let cursor = null;
    while (polling) {
      try {
        let page;
        do {
          page = await transports[self].poll(self, cursor);
          cursor = page.cursor;
          for (const s of page.signals) {
            const body = await openSignal(keys.signals, signalAad(ENV, CUIT, s.from, s.to, s.kind), s, s.kind, s.from);
            if (body === null || body.session !== session || body.kind === 'hello') {
              result.dropped++;
              continue;
            }
            if (self === B && body.kind === 'offer' && !offerWasHeld) {
              heldOffer = toLinkSignal(body);
              offerWasHeld = true;
              continue;
            }
            await link.handleSignal(toLinkSignal(body));
            if (self === B && body.kind === 'ice' && heldOffer !== null) {
              const offer = heldOffer;
              heldOffer = null;
              result.offerHeldUntilIce = true;
              await link.handleSignal(offer);
            }
          }
        } while (page.more && polling);
      } catch (e) {
        result.pollErrors.push(e?.name ?? typeof e);
      }
      await sleep(POLL_MS);
    }
  };
  const pollers = [poll(A, a), poll(B, b)];
  const finish = async () => {
    polling = false;
    await Promise.all(pollers);
    a.close();
    b.close();
    Object.assign(result, { configs, created, announced, states, stateNow: { a: a.state, b: b.state } });
    return result;
  };

  try {
    await Promise.all([a.start(), b.start()]);
    result.openMs = await waitFor(() => a.state === 'open' && b.state === 'open', 10_000);
    if (result.openMs === null) return await finish();

    // A → B: a bundle whose ct is 600 KiB, so the sender passes 256 KiB buffered and waits on bufferedamountlow;
    // a second message is sent at the same time, and its frames must not interleave with the bundle's.
    const bundle = {
      type: 'bundle',
      bundle: { registerId: A, fromSeq: 1, toSeq: 500, iv: randomBase64(12), ct: randomBase64((600 * 1024 * 3) / 4) },
    };
    const next = { type: 'bundle', bundle: { registerId: A, fromSeq: 501, toSeq: 600, iv: randomBase64(12), ct: randomBase64(150 * 1024) } };
    await Promise.all([a.send(bundle), a.send(next)]);
    result.bundleMs = await waitFor(() => got.b.length >= 2, 10_000);
    result.bundleCtLength = bundle.bundle.ct.length;
    result.bundleEqual = got.b.length === 2 && JSON.stringify(got.b[0]) === JSON.stringify(bundle);
    result.nextEqual = got.b.length === 2 && JSON.stringify(got.b[1]) === JSON.stringify(next);

    // B → A.
    const have = { type: 'have', have: { [A]: 500, [B]: 0 }, status: { name: 'Caja 2' } };
    await b.send(have);
    result.haveMs = await waitFor(() => got.a.length >= 1, 10_000);
    result.haveEqual = got.a.length === 1 && JSON.stringify(got.a[0]) === JSON.stringify(have);

    // 500 events as A signs and seals them, over the link: B opens them and checks A's proofs; one changed event, or B's
    // proofs on them, are refused. `bytes`: the sealed run with and without proofs.
    const events = Array.from({ length: 500 }, (_, i) => ({
      seq: i + 1,
      hlc: `${String(1_796_700_000_000 + i).padStart(15, '0')}.000000.${A}`,
      kind: 'product',
      entityId: crypto.randomUUID(),
      payload: { code: `P-${i}`, barcode: null, description: `Producto número ${i}`, price: 1000.5 + i, iva_kind: 'gravado', iva_id: 5, category: null, active: true },
    }));
    const aad = bundleAadV2(ENV, CUIT, A, 1, 500);
    const t0 = performance.now();
    const signedEvents = await signEvents(identityOf(A), events);
    const signMs = performance.now() - t0;
    const sealedRun = await encryptBundle(keys.bundles, aad, signedEvents);
    const before = got.b.length;
    await a.send({ type: 'bundle', bundle: { registerId: A, fromSeq: 1, toSeq: 500, ...sealedRun } });
    await waitFor(() => got.b.length > before, 10_000);
    const opened = await decryptBundle(keys.bundles, aad, got.b.pop().bundle);
    const t1 = performance.now();
    const genuine = await verifyEvents(A, opened);
    const verifyMs = performance.now() - t1;
    const tampered = opened.map((e, i) => (i === 250 ? { ...e, payload: { ...e.payload, price: 1 } } : e));
    result.signed = {
      genuine,
      tampered: await verifyEvents(A, tampered),
      byB: await verifyEvents(A, await signEvents(identityOf(B), events)),
      extractable: identityOf(A).privateKey.extractable,
      signMs: Math.round(signMs),
      verifyMs: Math.round(verifyMs),
      bytes: { signed: atob(sealedRun.ct).length, plain: atob((await encryptBundle(keys.bundles, aad, events)).ct).length },
    };

    // What the signals route stored, once both sides have trickled candidates: never the SDP in clear, offers and
    // answers open with this group's signals key to an SDP with its DTLS fingerprint, and nothing opens with another
    // group's key.
    const iceFrom = (id) => hub.stored.filter((s) => s.kind === 'ice' && s.from === id).length;
    result.iceMs = await waitFor(() => iceFrom(A) > 0 && iceFrom(B) > 0, 3_000);
    // Stored is not added: each side's poller still has to read the other's candidates and hand them to its link.
    result.addsMs = await waitFor(() => configs.length >= 2 && configs[0].adds >= 1 && configs[1].adds >= 1, 5_000);
    const stored = hub.stored;
    const count = { offer: 0, answer: 0, ice: 0, hello: 0 };
    let inClear = 0;
    let unopened = 0;
    let fingerprints = 0;
    let candidates = 0;
    let openWithOther = 0;
    let asAnother = 0;
    for (const s of stored) {
      count[s.kind]++;
      if (atob(s.ct).includes('a=fingerprint') || atob(s.iv).includes('a=fingerprint') || JSON.stringify(s).includes('a=fingerprint')) inClear++;
      const aad = signalAad(ENV, CUIT, s.from, s.to, s.kind);
      const body = await openSignal(keys.signals, aad, s, s.kind, s.from);
      if ((await openSignal(keys.signals, aad, s, s.kind, s.from === A ? B : A)) !== null) asAnother++;
      if (body === null) unopened++;
      else if (body.kind === 'offer' || body.kind === 'answer') fingerprints += body.sdp.includes('a=fingerprint') ? 1 : 0;
      else if (body.kind === 'ice') candidates += body.candidates.length;
      if ((await openSignal(otherKeys.signals, aad, s, s.kind)) !== null) openWithOther++;
    }
    result.signals = { stored: stored.length, count, iceFrom: { a: iceFrom(A), b: iceFrom(B) }, inClear, unopened, fingerprints, candidates, openWithOther, asAnother };

    // Over 4 MiB: refused before anything is sent, and the link keeps working.
    try {
      await a.send({ type: 'bundle', pad: 'x'.repeat(5 * 1024 * 1024) });
      result.bigSend = 'resolved';
    } catch (e) {
      result.bigSend = e?.name ?? typeof e;
    }
    result.afterBig = { a: a.state, b: b.state };
    await a.send({ type: 'ping', n: 1 });
    result.afterBigMs = await waitFor(() => got.b.length >= 3, 5_000);
    result.afterBigEqual = got.b.length === 3 && JSON.stringify(got.b[2]) === '{"type":"ping","n":1}';

    // Closing A closes B.
    a.close();
    result.aClosedAtOnce = a.state === 'closed';
    result.closeMs = await waitFor(() => b.state === 'closed', 5_000);
    result.bAfterClose = b.state;

    // A malformed salt from the peer closes the link, and handleSignal still resolves; no answer goes out.
    const plain = { rtc: { iceServers: [] } };
    const sentKinds = [];
    const record = async (s) => {
      sentKinds.push(s.kind);
    };
    const shortSalt = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(15))));
    const c = new PeerLink({ role: 'answerer', selfId: B, peerId: A, session: crypto.randomUUID(), scope, groupKey, sendSignal: record }, plain);
    const cResolved = await c.handleSignal({ kind: 'offer', sdp: 'v=0\r\n', salt: shortSalt }).then(() => true, () => false);
    const d = new PeerLink({ role: 'offerer', selfId: A, peerId: B, session: crypto.randomUUID(), scope, groupKey, sendSignal: record }, plain);
    await d.start();
    const dResolved = await d.handleSignal({ kind: 'answer', sdp: 'v=0\r\n', salt: '%not base64%' }).then(() => true, () => false);
    result.badSalt = { cResolved, c: c.state, dResolved, d: d.state, sentKinds };

    // The connect timeout closes a link even mid-negotiation (here at once, while the offer is being made), and
    // start() and later signals still resolve.
    const t = new PeerLink({ role: 'offerer', selfId: A, peerId: B, session: crypto.randomUUID(), scope, groupKey, sendSignal: async () => undefined }, { ...plain, connectTimeoutMs: 0 });
    const settled = (p) => Promise.race([p.then(() => 'resolved', () => 'rejected'), sleep(3_000).then(() => 'pending')]);
    const tStart = await settled(t.start());
    const tClosed = (await waitFor(() => t.state === 'closed', 2_000)) !== null;
    const tSignal = await settled(t.handleSignal({ kind: 'ice', candidates: [] }));
    result.timeout = { start: tStart, closed: tClosed, signal: tSignal };

    // Another group's key: the connection opens (DTLS does not know the group), but the first message does not
    // decrypt, which closes the receiver, and with it the sender.
    let e = null;
    let f = null;
    const wire = (to) => async (s) => {
      setTimeout(() => void to().handleSignal(s), 0);
    };
    const s2 = crypto.randomUUID();
    e = new PeerLink({ role: 'offerer', selfId: A, peerId: B, session: s2, scope, groupKey, sendSignal: wire(() => f) }, plain);
    f = new PeerLink({ role: 'answerer', selfId: B, peerId: A, session: s2, scope, groupKey: await generateGroupKey(), sendSignal: wire(() => e) }, plain);
    const gotF = [];
    f.onMessage = (m) => gotF.push(m);
    await e.start();
    const wrongOpenMs = await waitFor(() => e.state === 'open' && f.state === 'open', 10_000);
    if (wrongOpenMs !== null) await e.send({ type: 'ping', n: 2 }).catch(() => undefined);
    const wrongClosedMs = await waitFor(() => e.state === 'closed' && f.state === 'closed', 5_000);
    result.wrongGroup = { opened: wrongOpenMs !== null, closed: wrongClosedMs !== null, delivered: gotF.length };
    e.close();
    f.close();
    return await finish();
  } catch (e) {
    result.harnessError = e?.name ?? typeof e;
    return await finish();
  }
}

function check(r) {
  const states = JSON.stringify(r.states);
  assert.equal(r.harnessError, undefined, `the harness threw ${r.harnessError} (states ${states}, poll errors ${r.pollErrors})`);
  assert.ok(r.openMs !== null && r.openMs !== undefined, `both links reach open within 10 s (states ${states}, poll errors ${r.pollErrors})`);
  const s = r.signals;
  assert.equal(s.inClear, 0, 'no stored signal holds a=fingerprint in clear (base64-decoded ct and iv)');
  assert.equal(s.unopened, 0, "every stored signal opens with the group's signals key");
  assert.equal(s.fingerprints, 2, 'the offer and the answer open to an SDP with a=fingerprint');
  assert.equal(s.openWithOther, 0, "no stored signal opens with another group's signals key");
  assert.equal(s.asAnother, 0, "no stored signal opens as the other register's: its proof is its sender's");
  const { genuine, tampered, byB, extractable } = r.signed;
  assert.deepEqual({ genuine, tampered, byB, extractable }, { genuine: true, tampered: false, byB: false, extractable: false }, "500 events verify as A's after the link; changed or signed by B, they do not");
  assert.equal(s.count.offer, 1, 'one offer stored');
  assert.equal(s.count.answer, 1, 'one answer stored');
  assert.ok(r.iceMs !== null && s.iceFrom.a >= 1 && s.iceFrom.b >= 1 && s.candidates >= 2, 'both sides trickled candidates in ice signals');
  assert.deepEqual(r.pollErrors, [], 'handleSignal and the signal polls never threw');
  assert.equal(r.dropped, 0, 'every stored signal opened for its receiver');
  assert.deepEqual(r.configs.map((c) => c.iceServers), [0, 0], 'both links use the rtc configuration given (no ICE servers)');
  assert.ok(r.offerHeldUntilIce, "B got A's candidates before A's offer");
  assert.deepEqual(r.configs.map((c) => c.addsEarly), [0, 0], 'no candidate is added before the remote description');
  assert.ok(
    r.addsMs !== null && r.configs[0].adds >= 1 && r.configs[1].adds >= 1,
    'each side added the candidates it received (B the ones it held), waited for, not just stored',
  );

  assert.equal(r.created.length, 1, 'one data channel created, by the offerer');
  assert.equal(r.created[0].label, 'facturador-sync-v1', 'the channel label');
  assert.deepEqual(r.created[0].init, { ordered: true }, 'createDataChannel gets { ordered: true }');
  assert.deepEqual(
    r.announced,
    [
      { side: 'created', label: 'facturador-sync-v1', ordered: true, reliable: true },
      { side: 'received', label: 'facturador-sync-v1', ordered: true, reliable: true },
    ],
    'both ends hold one ordered, reliable facturador-sync-v1 channel',
  );

  assert.equal(r.bundleCtLength, 600 * KIB, 'the bundle ct is 600 KiB');
  assert.ok(r.bundleMs !== null, 'the bundle reaches B within 10 s');
  assert.ok(r.bundleEqual, "A's bundle arrives deep-equal on B");
  assert.ok(r.nextEqual, 'a message sent at the same time arrives after it, deep-equal');
  assert.deepEqual(r.created[0].runs.slice(0, 2), [0, 1], 'the bundle and the next message go out as msgIds 0 and 1');
  assert.equal(new Set(r.created[0].runs).size, r.created[0].runs.length, `frames of two messages never interleave (runs ${r.created[0].runs})`);
  assert.ok(r.created[0].frames >= 38, `the bundle went out in many frames (${r.created[0].frames})`);
  assert.ok(r.created[0].maxBuffered > 256 * KIB, `more than 256 KiB was buffered (${r.created[0].maxBuffered})`);
  // It stops queueing once past 256 KiB: at most one frame over, never the whole 600 KiB at once.
  assert.ok(r.created[0].maxBuffered <= 256 * KIB + 16 * KIB, `the sender waited past 256 KiB (peak ${r.created[0].maxBuffered})`);
  assert.ok(r.created[0].lowEvents >= 1, 'the channel signalled bufferedamountlow');
  assert.ok(r.haveMs !== null && r.haveEqual, "B's message arrives deep-equal on A");

  assert.equal(r.bigSend, 'RangeError', 'a 5 MiB send rejects with RangeError');
  assert.deepEqual(r.afterBig, { a: 'open', b: 'open' }, 'the link stays open after the refused send');
  assert.ok(r.afterBigMs !== null && r.afterBigEqual, 'the link still delivers after the refused send');

  assert.ok(r.aClosedAtOnce, 'close() closes A at once');
  assert.ok(r.closeMs !== null, `close() on A brings B to closed within 5 s (B is ${r.bAfterClose})`);
  assert.deepEqual(r.states, { a: ['open', 'closed'], b: ['open', 'closed'] }, 'each link reports open, then closed, once');

  assert.deepEqual(
    r.badSalt,
    { cResolved: true, c: 'closed', dResolved: true, d: 'closed', sentKinds: ['offer'] },
    'a malformed salt closes the link (answerer: 15 bytes; offerer: not base64), handleSignal resolves, no answer goes out',
  );
  assert.deepEqual(r.timeout, { start: 'resolved', closed: true, signal: 'resolved' }, 'the connect timeout closes the link mid-negotiation; start() and handleSignal() still resolve');
  assert.deepEqual(r.wrongGroup, { opened: true, closed: true, delivered: 0 }, "another group's link opens, delivers nothing, and closes on the first message");
  return { openMs: r.openMs, bundleMs: r.bundleMs, frames: r.created[0].frames, maxBuffered: r.created[0].maxBuffered, closeMs: r.closeMs, signals: s.stored, sign500Ms: r.signed.signMs, verify500Ms: r.signed.verifyMs, bytes: r.signed.bytes };
}

async function main() {
  await checkTranspiler();
  const modules = await transpileTree(Object.values(MODULES), ROOT);
  const urls = Object.fromEntries(Object.entries(MODULES).map(([name, path]) => [name, served(path.replace(/\.ts$/, '.js'))]));
  for (const path of Object.values(MODULES)) assert.ok(modules.has(path.replace(/\.ts$/, '.js')), `${path} transpiled`);

  const run = await launch({ args: ['--disable-features=WebRtcHideLocalIpsWithMdns'] });
  try {
    const page = await run.browser.newPage();
    // The live modules log a fixed reason and errorSummary (name and code) only; objects are shown as JSON, in order.
    let printing = Promise.resolve();
    page.on('console', (m) => {
      if (!['error', 'warn'].includes(m.type())) return;
      const parts = Promise.all(m.args().map((a) => a.jsonValue().then((v) => (typeof v === 'string' ? v : JSON.stringify(v)), () => '?')));
      printing = printing.then(async () => {
        const text = await parts;
        console.error(`  [console.${m.type()}] ${text.length ? text.join(' ') : m.text()}`);
      });
    });
    page.on('pageerror', (e) => console.error(`  [pageerror] ${e.name}`));
    await page.setRequestInterception(true);
    const aborted = [];
    page.on('request', (req) => {
      const url = new URL(req.url());
      const path = url.origin === BASE.origin && url.pathname.startsWith(basePath) ? url.pathname.slice(basePath.length) : null;
      if (path === '' || path === 'index.html') {
        void req.respond({ status: 200, contentType: 'text/html; charset=utf-8', body: HARNESS_HTML });
      } else if (path !== null && modules.has(path)) {
        void req.respond({ status: 200, contentType: 'text/javascript; charset=utf-8', body: modules.get(path) });
      } else {
        aborted.push(url.origin === BASE.origin ? url.pathname : url.origin);
        void req.abort();
      }
    });
    await page.goto(served(''));
    const r = await page.evaluate(harness, urls);
    await printing;
    const summary = check(r);
    assert.deepEqual(aborted, [], 'the page requested nothing but the harness and the live modules');
    console.log(`  ${CASE}`);
    console.log(`  open ${summary.openMs} ms, bundle ${summary.bundleMs} ms in ${summary.frames} frames (peak buffered ${summary.maxBuffered} B), close ${summary.closeMs} ms, ${summary.signals} signals`);
    console.log(`  500 events: signed in ${summary.sign500Ms} ms, verified in ${summary.verify500Ms} ms, ${summary.bytes.signed} B sealed (${summary.bytes.plain} B without proofs)`);
  } finally {
    await run.close();
  }
}

const watchdog = setTimeout(() => {
  console.error('e2e:live: failed: timed out');
  process.exit(1);
}, WATCHDOG_MS);
watchdog.unref();
try {
  await main();
  console.log('e2e:live: passed');
} catch (e) {
  // The message only: an assertion's actual and expected values are never printed.
  console.error(`e2e:live: failed: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
}
