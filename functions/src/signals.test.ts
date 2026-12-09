import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createMailbox, MailboxRequest, MailboxStore } from './mailbox';
import type { Room, RoomSide, RoomSignalInput, SignalInput, SignalStore, StoredRoomSignal, StoredSignal } from './signals';
import { pageStart, ROOM_TTL_MS, SIGNAL_TTL_MS } from './signals';
import { VerifyInput, VerifyResult } from './signature';
import { atOfMillis, compareAt, Cursor, StoredAt } from './wire';

const CUIT = '20111111112';
const OTHER_CUIT = '20999999995';
const BOX = `homo-${CUIT}`;
const REG_A = '3f2b8c1e-5a4d-4e6f-9b0a-1c2d3e4f5a6b';
const REG_B = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const REG_C = '0c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f';
const IV = Buffer.alloc(12, 7).toString('base64');
const CT = Buffer.from('signal ciphertext').toString('base64');
const T0 = 1_800_000_000_000;
/** A room id as the client derives it: base64url of 32 bytes, 43 characters. */
const roomOf = (seed: string): string => createHash('sha256').update(seed).digest('base64url');
const ROOM = roomOf('group key A');
const ROOM_B = roomOf('group key B');

const samePos = (a: { at: StoredAt; id: string }, c: Cursor): number => compareAt(a.at, c) || (a.id < c.id ? -1 : a.id > c.id ? 1 : 0);

/**
 * An in-memory signal store with Firestore's semantics: server timestamps from the clock (strictly increasing, as
 * commits are), documents ordered by `at` then id, cursors, TTL that deletes nothing by itself (Firestore's is lazy),
 * and room updates that are atomic like a transaction. Every call is recorded in `calls`.
 */
function memorySignals(clock: () => number) {
  const calls: string[] = [];
  const boxSignals = new Map<string, StoredSignal[]>();
  const rooms = new Map<string, Room>();
  const roomSignals = new Map<string, StoredRoomSignal[]>();
  let lastMs = -1;
  let sameMs = 0;
  let ids = 0;
  const serverAt = (): StoredAt => {
    const ms = clock();
    sameMs = ms === lastMs ? sameMs + 1 : 0;
    lastMs = ms;
    return { seconds: Math.floor(ms / 1000), nanos: (ms % 1000) * 1_000_000 + sameMs * 1_000 };
  };
  const autoId = (): string => `id${String(++ids).padStart(18, '0')}`;
  const sorted = <S extends { at: StoredAt; id: string }>(docs: S[]): S[] =>
    [...docs].sort((a, b) => compareAt(a.at, b.at) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const isOpen = (r: Room, now: number) => !r.closed && now - r.openedAt < ROOM_TTL_MS;

  const store: SignalStore = {
    async putSignal(box: string, s: SignalInput) {
      calls.push(`putSignal ${box}`);
      const doc: StoredSignal = { id: autoId(), from: s.from, to: s.to ?? '*', kind: s.kind, iv: s.iv, ct: s.ct, at: serverAt(), expireAt: clock() + SIGNAL_TTL_MS };
      boxSignals.set(box, [...(boxSignals.get(box) ?? []), doc]);
      return doc.id;
    },
    async listSignals(box, after, since, limit) {
      calls.push(`listSignals ${box} ${after ? `${after.seconds}.${after.nanos}.${after.id}` : '-'} ${since} ${limit}`);
      const from = atOfMillis(since);
      const rest = sorted(boxSignals.get(box) ?? []).filter((d) => compareAt(d.at, from) > 0 && (after === null || samePos(d, after) > 0));
      return { items: rest.slice(0, limit), more: rest.length > limit };
    },
    async getRoom(roomId) {
      calls.push('getRoom');
      const r = rooms.get(roomId);
      return r === undefined ? null : { ...r };
    },
    async openRoom(roomId, box, now) {
      calls.push(`openRoom ${box}`);
      const r = rooms.get(roomId);
      if (r !== undefined && isOpen(r, now)) return { outcome: r.box === box ? 'kept' : 'taken', expireAt: r.expireAt };
      rooms.set(roomId, { box, openedAt: now, expireAt: now + ROOM_TTL_MS, closed: false, count: 0 });
      return { outcome: 'created', expireAt: now + ROOM_TTL_MS };
    },
    async closeRoom(roomId, box) {
      calls.push(`closeRoom ${box}`);
      const r = rooms.get(roomId);
      if (r === undefined || r.box !== box) return false;
      r.closed = true;
      return true;
    },
    async putRoomSignal(roomId: string, side: RoomSide, box: string | null, s: RoomSignalInput, now: number) {
      calls.push(`putRoomSignal ${side}`);
      const r = rooms.get(roomId);
      if (r === undefined || !isOpen(r, now) || (box !== null && r.box !== box)) return 'closed';
      if (r.count >= 20) return 'full';
      r.count += 1;
      const doc: StoredRoomSignal = { id: autoId(), side, kind: s.kind, iv: s.iv, ct: s.ct, at: serverAt(), gen: r.openedAt };
      roomSignals.set(roomId, [...(roomSignals.get(roomId) ?? []), doc]);
      return 'stored';
    },
    async listRoomSignals(roomId, after, since, limit) {
      calls.push(`listRoomSignals ${since}`);
      const from = atOfMillis(since);
      const rest = sorted(roomSignals.get(roomId) ?? []).filter((d) => compareAt(d.at, from) >= 0 && (after === null || samePos(d, after) > 0));
      return { items: rest.slice(0, limit), more: rest.length > limit };
    },
  };
  /** Puts a signal straight into the box, as an instance with another clock might have written it. */
  const seed = (box: string, s: Omit<StoredSignal, 'id'>) => {
    const doc = { ...s, id: autoId() };
    boxSignals.set(box, [...(boxSignals.get(box) ?? []), doc]);
    return doc;
  };
  /** Puts a room signal straight into the room, as an instance with another clock might have written it. */
  const seedRoomSignal = (roomId: string, s: Omit<StoredRoomSignal, 'id'>) => {
    const doc = { ...s, id: autoId() };
    roomSignals.set(roomId, [...(roomSignals.get(roomId) ?? []), doc]);
    return doc;
  };
  return { store, calls, boxSignals, rooms, roomSignals, seed, seedRoomSignal };
}

/** The bundles side, reduced to what these tests need: an empty mailbox. */
function emptyBundles(): MailboxStore {
  return {
    put: async () => 'created',
    list: async () => ({ items: [], more: false }),
    ensureBox: async () => undefined,
    boxCreatedAt: async () => null,
  };
}

function setup(opts: { verify?: (i: VerifyInput) => VerifyResult; start?: number } = {}) {
  let t = opts.start ?? T0;
  const clock = () => t;
  const sig = memorySignals(clock);
  const verified: VerifyInput[] = [];
  const logs: Array<Record<string, unknown>> = [];
  const mailbox = createMailbox({
    store: emptyBundles(),
    signals: sig.store,
    now: clock,
    log: (e) => logs.push({ ...e }),
    verify: (i) => {
      verified.push(i);
      if (opts.verify) return opts.verify(i);
      // A certificate per test signer; `x-test-cuit` stands for a certificate of another business.
      return { ok: true, signer: i.headers['x-relay-cert'] ?? 'cert-A', cuit: i.headers['x-test-cuit'] ?? CUIT };
    },
  });
  return { mailbox, sig, verified, logs, advance: (ms: number) => (t += ms), now: clock };
}

type Headers = Record<string, string>;
const req = (method: string, path: string, body = '', headers: Headers = {}): MailboxRequest => ({
  method,
  path,
  body,
  headers: { 'content-type': 'application/json', ...headers },
});
const signalBody = (o: Record<string, unknown> = {}) => ({ from: REG_A, to: REG_B, kind: 'offer', iv: IV, ct: CT, ...o });
const postSignal = (o: Record<string, unknown> = {}, h: Headers = {}, env = 'homo') =>
  req('POST', `/api/sync/${env}/${CUIT}/signals`, JSON.stringify(signalBody(o)), h);
const getSignals = (forId: string, after: string | null = null, h: Headers = {}, env = 'homo') =>
  req('GET', `/api/sync/${env}/${CUIT}/signals?for=${forId}${after !== null ? `&after=${after}` : ''}`, '', h);
const bundleGet = (h: Headers = {}) => req('GET', `/api/sync/homo/${CUIT}/bundles`, '', h);
const openRoom = (roomId = ROOM, h: Headers = {}, env = 'homo', cuit = CUIT) =>
  req('POST', `/api/sync/${env}/${cuit}/pairing`, JSON.stringify({ roomId }), h);
const closeRoom = (roomId = ROOM, h: Headers = {}, env = 'homo', cuit = CUIT) => req('DELETE', `/api/sync/${env}/${cuit}/pairing/${roomId}`, '', h);
const memberPath = (roomId: string, env: string, cuit: string) => `/api/sync/${env}/${cuit}/pairing/${roomId}/signals`;
const memberPost = (o: Record<string, unknown> = {}, roomId = ROOM, h: Headers = {}, env = 'homo', cuit = CUIT) =>
  req('POST', memberPath(roomId, env, cuit), JSON.stringify({ kind: 'answer', iv: IV, ct: CT, ...o }), h);
const memberGet = (after: string | null = null, roomId = ROOM, h: Headers = {}, env = 'homo', cuit = CUIT) =>
  req('GET', `${memberPath(roomId, env, cuit)}${after !== null ? `?after=${after}` : ''}`, '', h);
const joinerPost = (o: Record<string, unknown> = {}, roomId = ROOM) =>
  req('POST', `/api/sync/pair/${roomId}/signals`, JSON.stringify({ kind: 'offer', iv: IV, ct: CT, ...o }));
const joinerGet = (after: string | null = null, roomId = ROOM) =>
  req('GET', `/api/sync/pair/${roomId}/signals${after !== null ? `?after=${after}` : ''}`);

const json = (r: { body: string }) => JSON.parse(r.body) as Record<string, unknown>;
type SignalPage = { signals: Array<Record<string, unknown>>; cursor: string | null; more: boolean };
const page = (r: { body: string }) => json(r) as unknown as SignalPage;
const iso = (ms: number) => new Date(ms).toISOString();

describe('signals', () => {
  it('stores a signal for 2 minutes and returns it to its addressee, and with to null to every register', async () => {
    const s = setup();
    const res = await s.mailbox(postSignal());
    assert.equal(res.status, 201);
    const { id } = json(res) as { id: string };
    assert.match(id, /^[A-Za-z0-9]{20}$/);
    const stored = s.sig.boxSignals.get(BOX) ?? [];
    assert.equal(stored.length, 1);
    assert.deepEqual(
      { from: stored[0].from, to: stored[0].to, kind: stored[0].kind, iv: stored[0].iv, ct: stored[0].ct, expireAt: stored[0].expireAt },
      { from: REG_A, to: REG_B, kind: 'offer', iv: IV, ct: CT, expireAt: T0 + 120_000 },
    );

    const forB = page(await s.mailbox(getSignals(REG_B)));
    assert.deepEqual(forB.signals, [{ id, from: REG_A, to: REG_B, kind: 'offer', iv: IV, ct: CT, at: iso(T0) }]);
    assert.equal(forB.cursor, `${T0 / 1000}.0.${id}`);
    assert.equal(forB.more, false);
    assert.deepEqual(page(await s.mailbox(getSignals(REG_C))).signals, []);

    // To null: stored as '*', read by every register, given back as null.
    s.advance(10);
    const hello = json(await s.mailbox(postSignal({ to: null, kind: 'hello' }))) as { id: string };
    assert.equal(s.sig.boxSignals.get(BOX)?.[1].to, '*');
    for (const reader of [REG_B, REG_C]) {
      const p = page(await s.mailbox(getSignals(reader, forB.cursor)));
      assert.deepEqual(p.signals, [{ id: hello.id, from: REG_A, to: null, kind: 'hello', iv: IV, ct: CT, at: iso(T0 + 10) }], reader);
    }
    // Each kind is accepted.
    for (const kind of ['answer', 'ice']) assert.equal((await s.mailbox(postSignal({ kind }))).status, 201, kind);

    // Two minutes later they are gone, though nothing deleted them yet.
    s.advance(120_000);
    assert.deepEqual(page(await s.mailbox(getSignals(REG_B))).signals, []);
    assert.equal(s.sig.boxSignals.get(BOX)?.length, 4);
  });

  it("answers every signals page with the server's time (now), so each reader judges a signal's age on one clock", async () => {
    const s = setup();
    await s.mailbox(postSignal({ to: null, kind: 'hello' }));
    s.advance(7_000);
    const first = json(await s.mailbox(getSignals(REG_B)));
    assert.equal(first['now'], iso(T0 + 7_000));
    assert.equal((first['signals'] as unknown[]).length, 1);
    // An empty page says it too.
    s.advance(1);
    const empty = json(await s.mailbox(getSignals(REG_C, first['cursor'] as string)));
    assert.deepEqual(empty, { signals: [], cursor: first['cursor'], more: false, now: iso(T0 + 7_001) });
  });

  it('leaves out signals for other registers and expired ones, before TTL deletes them', async () => {
    const s = setup();
    await s.mailbox(postSignal({ to: REG_C }));
    // Written by an instance whose clock ran behind: recent, but already past its expireAt.
    s.sig.seed(BOX, { from: REG_A, to: REG_B, kind: 'ice', iv: IV, ct: CT, at: atOfMillis(T0 + 1), expireAt: T0 - 1 });
    s.advance(5);
    const p = page(await s.mailbox(getSignals(REG_B)));
    assert.deepEqual(p.signals, []);
    // Both were read, so the cursor moves past them.
    const last = (s.sig.boxSignals.get(BOX) ?? [])[1];
    assert.equal(p.cursor, `${last.at.seconds}.${last.at.nanos}.${last.id}`);

    // A live one for B, read until the instant it expires.
    await s.mailbox(postSignal());
    s.advance(119_999);
    assert.equal(page(await s.mailbox(getSignals(REG_B, p.cursor))).signals.length, 1);
    s.advance(1);
    assert.deepEqual(page(await s.mailbox(getSignals(REG_B, p.cursor))).signals, []);
    assert.equal(s.sig.boxSignals.get(BOX)?.length, 3);
  });

  it('never returns signals older than 2 minutes, whatever the cursor', async () => {
    const s = setup();
    // Written 121 s ago by an instance whose clock ran ahead: not yet past its expireAt.
    const old = s.sig.seed(BOX, { from: REG_A, to: '*', kind: 'hello', iv: IV, ct: CT, at: atOfMillis(T0 - 121_000), expireAt: T0 + 60_000 });
    for (const after of [null, '1.0.a', `${old.at.seconds - 1}.0.${old.id}`]) {
      const p = page(await s.mailbox(getSignals(REG_B, after)));
      assert.deepEqual(p.signals, [], String(after));
      assert.equal(p.cursor, after, String(after));
    }
    const lists = s.sig.calls.filter((c) => c.startsWith('listSignals'));
    assert.equal(lists.length, 3);
    assert.ok(lists.every((c) => c.endsWith(` ${T0 - 120_000} 100`)));
  });

  it('reads at most 100 signals a request; the cursor is the last one read, filtered or not', async () => {
    const s = setup();
    for (let i = 0; i < 150; i++) {
      await s.mailbox(postSignal({ to: i < 100 ? REG_C : REG_B }, { 'x-relay-cert': `c${i}` }));
      s.advance(1);
    }
    const first = page(await s.mailbox(getSignals(REG_B, null, { 'x-relay-cert': 'reader' })));
    assert.deepEqual(first.signals, []);
    assert.equal(first.more, true);
    const hundredth = (s.sig.boxSignals.get(BOX) ?? [])[99];
    assert.equal(first.cursor, `${hundredth.at.seconds}.${hundredth.at.nanos}.${hundredth.id}`);
    const second = page(await s.mailbox(getSignals(REG_B, first.cursor, { 'x-relay-cert': 'reader' })));
    assert.equal(second.signals.length, 50);
    assert.equal(second.more, false);
  });

  it('400 for a bad from, to, kind, iv or ct, or a missing for; 413 over 16 KiB', async () => {
    const s = setup();
    const bad: Array<[string, MailboxRequest]> = [
      ['bad json', req('POST', `/api/sync/homo/${CUIT}/signals`, '{nope')],
      ['array', req('POST', `/api/sync/homo/${CUIT}/signals`, '[]')],
      ['from not a uuid', postSignal({ from: 'x' })],
      ['from uppercase', postSignal({ from: REG_A.toUpperCase() })],
      ['from missing', req('POST', `/api/sync/homo/${CUIT}/signals`, JSON.stringify({ to: REG_B, kind: 'offer', iv: IV, ct: CT }))],
      ['to not a uuid', postSignal({ to: 'everyone' })],
      ['to a number', postSignal({ to: 5 })],
      ['to missing', req('POST', `/api/sync/homo/${CUIT}/signals`, JSON.stringify({ from: REG_A, kind: 'offer', iv: IV, ct: CT }))],
      ['kind unknown', postSignal({ kind: 'bye' })],
      ['kind uppercase', postSignal({ kind: 'HELLO' })],
      ['kind missing', postSignal({ kind: undefined })],
      ['iv 11 bytes', postSignal({ iv: Buffer.alloc(11).toString('base64') })],
      ['iv not base64', postSignal({ iv: '!!!!!!!!!!!!!!!!' })],
      ['ct empty', postSignal({ ct: '' })],
      ['ct not base64', postSignal({ ct: 'not base64!' })],
      ['ct a number', postSignal({ ct: 7 })],
      ['for missing', req('GET', `/api/sync/homo/${CUIT}/signals`)],
      ['for missing, after given', req('GET', `/api/sync/homo/${CUIT}/signals?after=1800000000.0.a`)],
      ['for not a uuid', getSignals('x')],
      ['for repeated', req('GET', `/api/sync/homo/${CUIT}/signals?for=${REG_A}&for=${REG_B}`)],
      ['after malformed', getSignals(REG_A, '1800000000:0:a')],
      ['after empty', getSignals(REG_A, '')],
      ['after repeated', req('GET', `/api/sync/homo/${CUIT}/signals?for=${REG_A}&after=1.0.a&after=2.0.b`)],
    ];
    for (const [name, r] of bad) {
      const res = await s.mailbox(r);
      assert.equal(res.status, 400, name);
      assert.deepEqual(json(res), { error: 'bad_request' }, name);
    }
    const big = postSignal({ ct: 'A'.repeat(16 * 1024) });
    assert.equal((await s.mailbox(big)).status, 413);
    assert.equal((await s.mailbox(postSignal({}, { 'content-type': 'text/plain' }))).status, 415);
    assert.deepEqual(s.sig.calls, []);
    assert.equal(s.verified.length, 0);
    // Unknown keys are ignored, and not stored.
    assert.equal((await s.mailbox(postSignal({ extra: 'x' }))).status, 201);
    assert.equal((await s.mailbox(req('GET', `/api/sync/homo/${CUIT}/signals?for=${REG_B}&x=1`))).status, 200);
    assert.equal((s.sig.boxSignals.get(BOX)?.[0] as unknown as Record<string, unknown>)['extra'], undefined);
  });

  it('signs over sync-<env> and "GET /api/sync/homo/<cuit>/signals?for=…&after=…"', async () => {
    const s = setup();
    const headers = { 'x-relay-cert': 'c', 'x-relay-time': '1', 'x-relay-signature': 's' };
    const path = `/api/sync/homo/${CUIT}/signals?for=${REG_B}&after=1800000000.0.abc`;
    await s.mailbox(req('GET', path, '', headers));
    const p = postSignal({}, headers, 'prod');
    await s.mailbox(p);
    await s.mailbox(openRoom(ROOM, headers));
    await s.mailbox(memberPost({}, ROOM, headers));
    await s.mailbox(memberGet('1800000000.0.abc', ROOM, headers));
    await s.mailbox(closeRoom(ROOM, headers));
    assert.deepEqual(
      s.verified.map((v) => [v.target, v.soapAction, v.body]),
      [
        ['sync-homo', `GET ${path}`, ''],
        ['sync-prod', `POST /api/sync/prod/${CUIT}/signals`, p.body],
        ['sync-homo', `POST /api/sync/homo/${CUIT}/pairing`, JSON.stringify({ roomId: ROOM })],
        ['sync-homo', `POST /api/sync/homo/${CUIT}/pairing/${ROOM}/signals`, JSON.stringify({ kind: 'answer', iv: IV, ct: CT })],
        ['sync-homo', `GET /api/sync/homo/${CUIT}/pairing/${ROOM}/signals?after=1800000000.0.abc`, ''],
        ['sync-homo', `DELETE /api/sync/homo/${CUIT}/pairing/${ROOM}`, ''],
      ],
    );
    assert.ok(s.verified.every((v) => v.headers['x-relay-cert'] === 'c' && v.now === T0));
    // The prod box is its own.
    assert.equal(s.sig.calls[1], `putSignal prod-${CUIT}`);
  });

  it('401 for a refused signature and cuit_mismatch for another CUIT, without touching the store', async () => {
    const signed = () => [postSignal(), getSignals(REG_A), openRoom(), closeRoom(), memberPost(), memberGet()];
    const refused = setup({ verify: () => ({ ok: false, reason: 'bad_signature' }) });
    for (const r of signed()) {
      const res = await refused.mailbox(r);
      assert.equal(res.status, 401, `${r.method} ${r.path}`);
      assert.equal(res.headers['X-Relay-Error'], 'bad_signature');
      assert.deepEqual(json(res), { error: 'bad_signature' });
    }
    assert.deepEqual(refused.sig.calls, []);
    for (const cuit of [OTHER_CUIT, null]) {
      const other = setup({ verify: () => ({ ok: true, signer: 'cert-A', cuit }) });
      for (const r of signed()) {
        const res = await other.mailbox(r);
        assert.equal(res.status, 401, `${r.method} ${r.path}`);
        assert.equal(res.headers['X-Relay-Error'], 'cuit_mismatch');
        assert.deepEqual(json(res), { error: 'cuit_mismatch' });
      }
      assert.deepEqual(other.sig.calls, []);
    }
  });

  it('signal requests have their own windows: the 241st in a minute from one signer, or across signers of one environment on this instance, gets 429', async () => {
    const one = setup();
    for (let i = 0; i < 240; i++) {
      const r = i % 2 === 0 ? getSignals(REG_A) : postSignal();
      assert.equal((await one.mailbox(r)).status, i % 2 === 0 ? 200 : 201, String(i));
    }
    for (const r of [getSignals(REG_A), postSignal()]) {
      const res = await one.mailbox(r);
      assert.equal(res.status, 429);
      assert.deepEqual(json(res), { error: 'rate_limited' });
    }
    one.advance(60_000);
    assert.equal((await one.mailbox(getSignals(REG_A))).status, 200);

    const many = setup();
    for (let i = 0; i < 240; i++) assert.equal((await many.mailbox(getSignals(REG_A, null, { 'x-relay-cert': `c${i}` }))).status, 200, String(i));
    assert.equal((await many.mailbox(getSignals(REG_A, null, { 'x-relay-cert': 'c-new' }))).status, 429);
    assert.equal((await many.mailbox(getSignals(REG_A, null, { 'x-relay-cert': 'c-new' }, 'prod'))).status, 200);
  });

  it('a flood of signal and pairing requests never 429s a bundle request', async () => {
    const s = setup();
    for (let i = 0; i < 240; i++) assert.equal((await s.mailbox(getSignals(REG_A))).status, 200, String(i));
    for (let i = 0; i < 120; i++) assert.equal((await s.mailbox(openRoom())).status, i === 0 ? 201 : 200, String(i));
    assert.equal((await s.mailbox(getSignals(REG_A))).status, 429);
    assert.equal((await s.mailbox(openRoom())).status, 429);
    assert.equal((await s.mailbox(bundleGet())).status, 200);

    const b = setup();
    for (let i = 0; i < 120; i++) assert.equal((await b.mailbox(bundleGet())).status, 200, String(i));
    assert.equal((await b.mailbox(bundleGet())).status, 429);
    assert.equal((await b.mailbox(getSignals(REG_A))).status, 200);
    assert.equal((await b.mailbox(openRoom())).status, 201);
  });
});

describe('pairing rooms', () => {
  it('a member opens a room (201); the same box again keeps it (200); another box gets 409 room_taken', async () => {
    const s = setup();
    const created = await s.mailbox(openRoom());
    assert.equal(created.status, 201);
    assert.deepEqual(json(created), { roomId: ROOM, expiresAt: iso(T0 + 600_000) });
    assert.deepEqual(s.sig.rooms.get(ROOM), { box: BOX, openedAt: T0, expireAt: T0 + 600_000, closed: false, count: 0 });

    s.advance(30_000);
    const kept = await s.mailbox(openRoom());
    assert.equal(kept.status, 200);
    assert.deepEqual(json(kept), { roomId: ROOM, expiresAt: iso(T0 + 600_000) });
    assert.deepEqual(s.sig.rooms.get(ROOM), { box: BOX, openedAt: T0, expireAt: T0 + 600_000, closed: false, count: 0 });

    for (const r of [openRoom(ROOM, {}, 'prod'), openRoom(ROOM, { 'x-test-cuit': OTHER_CUIT }, 'homo', OTHER_CUIT)]) {
      const taken = await s.mailbox(r);
      assert.equal(taken.status, 409, r.path);
      assert.deepEqual(json(taken), { error: 'room_taken' });
    }
    assert.equal(s.sig.rooms.get(ROOM)?.box, BOX);
  });

  it('400 for a malformed room id, 413 over 1 KiB, 415 for another content type', async () => {
    const s = setup();
    const path = `/api/sync/homo/${CUIT}/pairing`;
    for (const body of [
      JSON.stringify({ roomId: ROOM.slice(1) }),
      JSON.stringify({ roomId: `${ROOM}A` }),
      JSON.stringify({ roomId: `${ROOM.slice(2)}+/` }),
      JSON.stringify({ roomId: `${ROOM.slice(1)}=` }),
      JSON.stringify({ roomId: 5 }),
      JSON.stringify({}),
      '[]',
      'nope',
    ]) {
      const res = await s.mailbox(req('POST', path, body));
      assert.equal(res.status, 400, body);
      assert.deepEqual(json(res), { error: 'bad_request' }, body);
    }
    assert.equal((await s.mailbox(req('POST', path, JSON.stringify({ roomId: ROOM, pad: 'x'.repeat(1024) })))).status, 413);
    assert.equal((await s.mailbox(req('POST', path, JSON.stringify({ roomId: ROOM }), { 'content-type': 'text/plain' }))).status, 415);
    assert.deepEqual(s.sig.calls, []);
    assert.equal(s.verified.length, 0);
  });

  it('the joiner route needs no certificate, but only while the room is open: 404 after 10 minutes, after DELETE, and for an unknown room', async () => {
    const s = setup();
    for (const r of [joinerGet(), joinerPost()]) {
      const res = await s.mailbox(r);
      assert.equal(res.status, 404, `unknown ${r.method}`);
      assert.deepEqual(json(res), { error: 'not_found' });
    }
    await s.mailbox(openRoom());
    assert.equal((await s.mailbox(joinerPost())).status, 201);
    assert.equal((await s.mailbox(joinerGet())).status, 200);
    assert.equal(s.verified.length, 1); // only the member's open

    s.advance(ROOM_TTL_MS - 1);
    assert.equal((await s.mailbox(joinerGet())).status, 200);
    s.advance(1);
    for (const r of [joinerGet(), joinerPost(), memberGet(), memberPost()]) assert.equal((await s.mailbox(r)).status, 404, `expired ${r.method} ${r.path}`);

    assert.equal((await s.mailbox(openRoom())).status, 201);
    assert.equal((await s.mailbox(joinerGet())).status, 200);
    const closed = await s.mailbox(closeRoom());
    assert.equal(closed.status, 200);
    assert.deepEqual(json(closed), {});
    for (const r of [joinerGet(), joinerPost(), memberGet(), memberPost()]) assert.equal((await s.mailbox(r)).status, 404, `closed ${r.method} ${r.path}`);
    // Closing again is still the box's own room; an unknown room is not.
    assert.equal((await s.mailbox(closeRoom())).status, 200);
    assert.equal((await s.mailbox(closeRoom(ROOM_B))).status, 404);
  });

  it("each side reads only the other side's signals, tagged by the server", async () => {
    const s = setup();
    await s.mailbox(openRoom());
    // The joiner tries to pose as the member: the server ignores the field.
    assert.equal((await s.mailbox(joinerPost({ kind: 'offer', side: 'member' }))).status, 201);
    s.advance(5);
    const forMember = page(await s.mailbox(memberGet()));
    const offer = (s.sig.roomSignals.get(ROOM) ?? [])[0];
    assert.equal(offer.side, 'joiner');
    assert.deepEqual(forMember.signals, [{ id: offer.id, side: 'joiner', kind: 'offer', iv: IV, ct: CT, at: iso(T0) }]);
    assert.equal(forMember.cursor, `${offer.at.seconds}.${offer.at.nanos}.${offer.id}`);
    // The joiner does not get its own offer back, but its cursor moves past it.
    const joinerFirst = page(await s.mailbox(joinerGet()));
    assert.deepEqual(joinerFirst.signals, []);
    assert.equal(joinerFirst.cursor, forMember.cursor);

    assert.equal((await s.mailbox(memberPost({ kind: 'answer', side: 'joiner' }))).status, 201);
    assert.equal((await s.mailbox(memberPost({ kind: 'ice' }))).status, 201);
    const forJoiner = page(await s.mailbox(joinerGet(joinerFirst.cursor)));
    assert.deepEqual(forJoiner.signals.map((x) => [x['side'], x['kind']]), [
      ['member', 'answer'],
      ['member', 'ice'],
    ]);
    assert.deepEqual(Object.keys(forJoiner.signals[0]).sort(), ['at', 'ct', 'id', 'iv', 'kind', 'side']);
    assert.equal(forJoiner.more, false);
    assert.deepEqual(page(await s.mailbox(memberGet(forMember.cursor))).signals, []);
    // A room signal of another kind is refused.
    for (const kind of ['hello', 'bye', undefined]) assert.equal((await s.mailbox(joinerPost({ kind }))).status, 400, String(kind));
    assert.equal((await s.mailbox(joinerPost({ iv: 'x' }))).status, 400);
    assert.equal((await s.mailbox(memberPost({ ct: '' }))).status, 400);
    assert.equal((await s.mailbox(joinerGet('nope'))).status, 400);
  });

  it('a room holds at most 20 signals (409 room_full) of at most 16 KiB (413)', async () => {
    const s = setup();
    await s.mailbox(openRoom());
    for (let i = 0; i < 20; i++) assert.equal((await s.mailbox(i % 2 === 0 ? joinerPost() : memberPost())).status, 201, String(i));
    for (const r of [joinerPost(), memberPost()]) {
      const res = await s.mailbox(r);
      assert.equal(res.status, 409);
      assert.deepEqual(json(res), { error: 'room_full' });
    }
    assert.equal(s.sig.rooms.get(ROOM)?.count, 20);
    assert.equal(s.sig.roomSignals.get(ROOM)?.length, 20);

    // Exactly 16 KiB is accepted; one byte more is not.
    await s.mailbox(openRoom(ROOM_B));
    const sized = (bytes: number) => {
      const base = JSON.stringify({ kind: 'offer', iv: IV, ct: '' }).length;
      const ct = 'A'.repeat(Math.floor((bytes - base) / 4) * 4);
      const body = JSON.stringify({ kind: 'offer', iv: IV, ct });
      return req('POST', `/api/sync/pair/${ROOM_B}/signals`, body + ' '.repeat(bytes - body.length));
    };
    assert.equal(Buffer.byteLength(sized(16 * 1024).body), 16 * 1024);
    assert.equal((await s.mailbox(sized(16 * 1024))).status, 201);
    const tooBig = await s.mailbox(sized(16 * 1024 + 1));
    assert.equal(tooBig.status, 413);
    assert.deepEqual(json(tooBig), { error: 'payload_too_large' });
    const memberBig = memberPost({ ct: 'A'.repeat(16 * 1024) }, ROOM_B);
    assert.equal((await s.mailbox(memberBig)).status, 413);
    assert.equal((await s.mailbox(req('POST', `/api/sync/pair/${ROOM_B}/signals`, '{}', { 'content-type': 'text/plain' }))).status, 415);
    assert.equal(s.sig.rooms.get(ROOM_B)?.count, 1);
  });

  it('the 61st request in a minute to one room gets 429, whichever side sends it', async () => {
    const s = setup();
    await s.mailbox(openRoom());
    for (let i = 0; i < 60; i++) assert.equal((await s.mailbox(i % 2 === 0 ? memberGet() : joinerGet())).status, 200, String(i));
    for (const r of [memberGet(), joinerGet(), memberPost(), joinerPost()]) {
      const res = await s.mailbox(r);
      assert.equal(res.status, 429, `${r.method} ${r.path}`);
      assert.deepEqual(json(res), { error: 'rate_limited' });
    }
    // Another room has its own window.
    await s.mailbox(openRoom(ROOM_B));
    assert.equal((await s.mailbox(joinerGet(null, ROOM_B))).status, 200);
    s.advance(60_000);
    assert.equal((await s.mailbox(joinerGet())).status, 200);
    assert.equal((await s.mailbox(memberGet())).status, 200);
  });

  it('unsigned room requests past 120 a minute get 429 before any store read', async () => {
    const s = setup();
    await s.mailbox(openRoom());
    for (let i = 0; i < 120; i++) assert.equal((await s.mailbox(joinerGet(null, roomOf(`guess ${i}`)))).status, 404, String(i));
    const before = [...s.sig.calls];
    for (const r of [joinerGet(null, roomOf('guess 120')), joinerGet(), joinerPost()]) {
      const res = await s.mailbox(r);
      assert.equal(res.status, 429, `${r.method} ${r.path}`);
      assert.deepEqual(json(res), { error: 'rate_limited' });
    }
    assert.deepEqual(s.sig.calls, before);
    // Signed requests do not share that window.
    assert.equal((await s.mailbox(memberGet())).status, 200);
    s.advance(60_000);
    assert.equal((await s.mailbox(joinerGet())).status, 200);
  });

  it("a member's signed pairing requests count only in the room's window: the 121st in a minute for one room gets 429", async () => {
    const s = setup();
    for (let i = 0; i < 120; i++) assert.equal((await s.mailbox(openRoom())).status, i === 0 ? 201 : 200, String(i));
    for (const r of [openRoom(), closeRoom(), memberGet(), memberPost()]) {
      const res = await s.mailbox(r);
      assert.equal(res.status, 429, `${r.method} ${r.path}`);
      assert.deepEqual(json(res), { error: 'rate_limited' });
    }
    // The room's window is the room's: a signer with requests to spare is refused there too.
    const C = { 'x-relay-cert': 'cert-C' };
    for (const r of [openRoom(ROOM, C), closeRoom(ROOM, C), memberGet(null, ROOM, C), memberPost({}, ROOM, C)]) {
      assert.equal((await s.mailbox(r)).status, 429, `cert-C ${r.method} ${r.path}`);
    }
    assert.equal((await s.mailbox(openRoom(ROOM_B, C))).status, 201);
    // The same signer's bundles and signals pass.
    assert.equal((await s.mailbox(bundleGet())).status, 200);
    assert.equal((await s.mailbox(getSignals(REG_A))).status, 200);
    assert.equal((await s.mailbox(postSignal())).status, 201);
    // The joiner's requests are counted in the room's 60, not in the members' 120.
    assert.equal((await s.mailbox(joinerGet())).status, 200);
    s.advance(60_000);
    assert.equal((await s.mailbox(openRoom())).status, 200);
  });

  it("a member's signed pairing requests also have a per-signer window across rooms: the 121st gets 429 before any store call", async () => {
    const s = setup();
    for (let i = 0; i < 120; i++) assert.equal((await s.mailbox(openRoom(roomOf(`room ${i}`)))).status, 201, String(i));
    const before = [...s.sig.calls];
    const fresh = roomOf('never opened');
    for (const r of [openRoom(roomOf('room 120')), openRoom(fresh), closeRoom(roomOf('room 0')), memberGet(null, roomOf('room 0')), memberPost({}, fresh)]) {
      const res = await s.mailbox(r);
      assert.equal(res.status, 429, `${r.method} ${r.path}`);
      assert.deepEqual(json(res), { error: 'rate_limited' });
    }
    for (let i = 0; i < 50; i++) await s.mailbox(memberGet(null, fresh));
    assert.deepEqual(s.sig.calls, before);
    // The refused requests created no per-room count: another signer has all of that room's 120.
    const B = { 'x-relay-cert': 'cert-B' };
    assert.equal((await s.mailbox(openRoom(fresh, B))).status, 201);
    for (let i = 1; i < 120; i++) assert.equal((await s.mailbox(openRoom(fresh, B))).status, 200, String(i));
    // That signer's bundles and signals pass.
    assert.equal((await s.mailbox(bundleGet())).status, 200);
    assert.equal((await s.mailbox(getSignals(REG_A))).status, 200);
    s.advance(60_000);
    assert.equal((await s.mailbox(openRoom(roomOf('room 120')))).status, 201);
  });

  it("a member's room request for another box gets 404", async () => {
    const s = setup();
    await s.mailbox(openRoom());
    await s.mailbox(joinerPost());
    const other = { 'x-test-cuit': OTHER_CUIT };
    for (const r of [
      memberGet(null, ROOM, {}, 'prod'),
      memberPost({}, ROOM, {}, 'prod'),
      closeRoom(ROOM, {}, 'prod'),
      memberGet(null, ROOM, other, 'homo', OTHER_CUIT),
      memberPost({}, ROOM, other, 'homo', OTHER_CUIT),
      closeRoom(ROOM, other, 'homo', OTHER_CUIT),
    ]) {
      const res = await s.mailbox(r);
      assert.equal(res.status, 404, `${r.method} ${r.path}`);
      assert.deepEqual(json(res), { error: 'not_found' });
    }
    assert.equal(s.sig.rooms.get(ROOM)?.count, 1);
    assert.equal(s.sig.rooms.get(ROOM)?.closed, false);
    // The room's own box still reads it.
    assert.equal(page(await s.mailbox(memberGet())).signals.length, 1);
  });

  it('a closed or expired room reopened by POST starts with count 0 and lists only new signals', async () => {
    const s = setup();
    await s.mailbox(openRoom());
    for (let i = 0; i < 20; i++) await s.mailbox(joinerPost());
    assert.equal((await s.mailbox(joinerPost())).status, 409);
    assert.equal((await s.mailbox(closeRoom())).status, 200);
    s.advance(1_000);
    assert.equal((await s.mailbox(openRoom())).status, 201);
    assert.equal(s.sig.rooms.get(ROOM)?.count, 0);
    assert.equal((await s.mailbox(joinerPost({ kind: 'ice' }))).status, 201);
    const afterClose = page(await s.mailbox(memberGet()));
    assert.deepEqual(afterClose.signals.map((x) => x['kind']), ['ice']);

    s.advance(ROOM_TTL_MS);
    assert.equal((await s.mailbox(joinerGet())).status, 404);
    assert.equal((await s.mailbox(openRoom())).status, 201);
    assert.equal(s.sig.rooms.get(ROOM)?.count, 0);
    assert.equal((await s.mailbox(joinerPost({ kind: 'answer' }))).status, 201);
    const afterExpiry = page(await s.mailbox(memberGet()));
    assert.deepEqual(afterExpiry.signals.map((x) => x['kind']), ['answer']);
    assert.equal(s.sig.roomSignals.get(ROOM)?.length, 22);
    assert.deepEqual(
      (s.sig.roomSignals.get(ROOM) ?? []).slice(-2).map((x) => x.gen),
      [T0 + 1_000, T0 + 1_000 + ROOM_TTL_MS],
    );
  });

  it("a room lists its own opening's signals by generation, not by comparing the server's clock with the function's", async () => {
    const s = setup();
    await s.mailbox(openRoom());
    assert.equal((await s.mailbox(closeRoom())).status, 200);
    s.advance(1_000);
    await s.mailbox(openRoom()); // opened at T0 + 1 s
    // Stamped by a server clock 2 s behind the function's: before openedAt, but of this opening.
    const behind = s.sig.seedRoomSignal(ROOM, { side: 'joiner', kind: 'offer', iv: IV, ct: CT, at: atOfMillis(T0 - 1_000), gen: T0 + 1_000 });
    // Of the previous opening, stamped after this one opened (a server clock ahead): left out.
    s.sig.seedRoomSignal(ROOM, { side: 'joiner', kind: 'ice', iv: IV, ct: CT, at: atOfMillis(T0 + 1_500), gen: T0 });
    const p = page(await s.mailbox(memberGet()));
    assert.deepEqual(p.signals.map((x) => x['id']), [behind.id]);
    // The read starts 5 s before the opening, only to bound it.
    assert.ok(s.sig.calls.includes(`listRoomSignals ${T0 + 1_000 - 5_000}`));
  });

  it('404 for a malformed room id or another path; 405 for a method the route does not take', async () => {
    const s = setup();
    for (const path of [
      `/api/sync/pair/${ROOM.slice(1)}/signals`,
      `/api/sync/pair/${ROOM}A/signals`,
      `/api/sync/pair/${ROOM.slice(1)}=/signals`,
      `/api/sync/pair/${ROOM.slice(1)}+/signals`,
      `/api/sync/pair/${ROOM}`,
      `/api/sync/pair/${ROOM}/signals/x`,
      `/api/sync/pair/${ROOM}/signals/`,
      `/api/sync/prod/pair/${ROOM}/signals`,
      `/api/sync/homo/${CUIT}/pairing/${ROOM.slice(1)}`,
      `/api/sync/homo/${CUIT}/pairing/${ROOM}/x`,
      `/api/sync/homo/${CUIT}/pairing/`,
      `/api/sync/homo/${CUIT}/signals/x`,
      `/api/sync/homo/2011111111/signals`,
    ]) {
      assert.equal((await s.mailbox(req('GET', path))).status, 404, path);
    }
    const methods: Array<[string, string]> = [
      ['GET', `/api/sync/homo/${CUIT}/pairing`],
      ['DELETE', `/api/sync/homo/${CUIT}/pairing`],
      ['GET', `/api/sync/homo/${CUIT}/pairing/${ROOM}`],
      ['POST', `/api/sync/homo/${CUIT}/pairing/${ROOM}`],
      ['DELETE', `/api/sync/homo/${CUIT}/pairing/${ROOM}/signals`],
      ['DELETE', `/api/sync/pair/${ROOM}/signals`],
      ['PUT', `/api/sync/pair/${ROOM}/signals`],
    ];
    for (const [method, path] of methods) assert.equal((await s.mailbox(req(method, path))).status, 405, `${method} ${path}`);
    assert.equal(s.verified.length, 0);
    assert.deepEqual(s.sig.calls, []);
    // A foreign Origin is refused on the joiner route too.
    assert.equal((await s.mailbox(req('GET', `/api/sync/pair/${ROOM}/signals`, '', { origin: 'https://evil.example' }))).status, 403);
  });

  it('logs carry no room id, signal content or certificate', async () => {
    const s = setup();
    const cert = { 'x-relay-cert': 'MIIcertificate', 'x-relay-signature': 'c2lnbmF0dXJl', 'x-relay-time': '2026-12-07T00:00:00Z' };
    await s.mailbox(postSignal({}, cert));
    await s.mailbox(getSignals(REG_B, null, cert));
    await s.mailbox(openRoom(ROOM, cert));
    await s.mailbox(memberPost({}, ROOM, cert));
    await s.mailbox(joinerPost());
    await s.mailbox(joinerGet());
    await s.mailbox(memberGet(null, ROOM, cert));
    await s.mailbox(joinerGet(null, ROOM_B));
    await s.mailbox(joinerPost({ kind: 'nope' }));
    await s.mailbox(closeRoom(ROOM, cert));
    const allowed = new Set(['env', 'route', 'status', 'ms', 'count', 'reason']);
    for (const l of s.logs) {
      for (const k of Object.keys(l)) assert.ok(allowed.has(k), `unexpected key ${k}`);
      assert.ok('env' in l && 'route' in l && 'status' in l && 'ms' in l && 'count' in l);
    }
    assert.deepEqual(
      s.logs.map((l) => [l['env'], l['route'], l['status'], l['count'], l['reason']]),
      [
        ['homo', 'signals', 201, 1, undefined],
        ['homo', 'signals', 200, 1, undefined],
        ['homo', 'pairing', 201, 0, undefined],
        ['homo', 'room', 201, 1, undefined],
        ['pair', 'room', 201, 1, undefined],
        ['pair', 'room', 200, 1, undefined],
        ['homo', 'room', 200, 1, undefined],
        ['pair', 'room', 404, 0, 'not_found'],
        ['pair', 'room', 400, 0, 'bad_request'],
        ['homo', 'pairing', 200, 0, undefined],
      ],
    );
    const text = JSON.stringify(s.logs);
    for (const secret of [ROOM, ROOM_B, IV, CT, REG_A, REG_B, CUIT, 'MIIcertificate', 'c2lnbmF0dXJl']) {
      assert.ok(!text.includes(secret), `log leaks ${secret}`);
    }
  });

  it('500 store_error when the signal store fails, without leaking the error', async () => {
    const boom = async (): Promise<never> => {
      throw new Error(`boom: ${ROOM} secret`);
    };
    const logs: Array<Record<string, unknown>> = [];
    const mailbox = createMailbox({
      store: emptyBundles(),
      signals: { putSignal: boom, listSignals: boom, getRoom: boom, openRoom: boom, closeRoom: boom, putRoomSignal: boom, listRoomSignals: boom },
      now: () => T0,
      log: (e) => logs.push({ ...e }),
      verify: () => ({ ok: true, signer: 'cert-A', cuit: CUIT }),
    });
    for (const r of [postSignal(), getSignals(REG_A), openRoom(), closeRoom(), memberPost(), memberGet(), joinerPost(), joinerGet()]) {
      const res = await mailbox(r);
      assert.equal(res.status, 500, `${r.method} ${r.path}`);
      assert.deepEqual(json(res), { error: 'store_error' });
    }
    assert.ok(!JSON.stringify(logs).includes('secret'));
  });
});

describe('pageStart', () => {
  const floorMs = T0 + 1_000;
  const floor = atOfMillis(floorMs);
  const at = (ms: number, id = 'x'): Cursor => ({ ...atOfMillis(ms), id });

  it('starts at the floor without a cursor', () => {
    assert.deepEqual(pageStart(null, floorMs, false), { from: floor, inclusive: false });
    assert.deepEqual(pageStart(null, floorMs, true), { from: floor, inclusive: true });
  });

  it('exclusive floor (signals): the cursor only when it is after the floor', () => {
    assert.deepEqual(pageStart(at(floorMs - 1), floorMs, false), { from: floor, inclusive: false });
    assert.deepEqual(pageStart(at(floorMs), floorMs, false), { from: floor, inclusive: false });
    assert.deepEqual(pageStart(at(floorMs + 1), floorMs, false), { after: at(floorMs + 1) });
    const oneNanoLater = { seconds: floor.seconds, nanos: floor.nanos + 1, id: 'x' };
    assert.deepEqual(pageStart(oneNanoLater, floorMs, false), { after: oneNanoLater });
  });

  it('inclusive floor (rooms): the cursor when it is at or after the floor', () => {
    assert.deepEqual(pageStart(at(floorMs - 1), floorMs, true), { from: floor, inclusive: true });
    assert.deepEqual(pageStart(at(floorMs), floorMs, true), { after: at(floorMs) });
    assert.deepEqual(pageStart(at(floorMs + 1), floorMs, true), { after: at(floorMs + 1) });
  });
});
