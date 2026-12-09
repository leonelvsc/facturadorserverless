import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, Timestamp, type Firestore } from 'firebase-admin/firestore';
import { firestoreStore, type MailboxStore } from './mailbox';
import { firestoreSignalStore, ROOM_TTL_MS, SIGNAL_TTL_MS, type SignalStore } from './signals';
import { atOfMillis, type Cursor } from './wire';

// The Firestore stores against the local emulator (`npm run test:functions:emulator`, project `demo-facturador`, which
// the emulator never maps to a real project). Without FIRESTORE_EMULATOR_HOST they are skipped, so
// `npm run test:functions` stays offline. Every test writes under ids of its own run, so runs never collide.

const EMULATOR = process.env['FIRESTORE_EMULATOR_HOST'];
const skip = EMULATOR === undefined || EMULATOR === '' ? 'FIRESTORE_EMULATOR_HOST is not set: run npm run test:functions:emulator' : false;
const RUN = randomUUID().slice(0, 8);
const REG = '3f2b8c1e-5a4d-4e6f-9b0a-1c2d3e4f5a6b';
const IV = Buffer.alloc(12, 7).toString('base64');
const CT = Buffer.from('ciphertext').toString('base64');
/** 2027-01-15: far from the emulator's own clock, so tests that set `at` never meet documents stamped by it. */
const T = 1_800_000_000_000;

const roomId = (name: string) => createHash('sha256').update(`${RUN} ${name}`).digest('base64url');
const box = (name: string) => `homo-${RUN}-${name}`;
const ts = (ms: number) => Timestamp.fromMillis(ms);
const cursorAt = (ms: number, id: string): Cursor => ({ ...atOfMillis(ms), id });

describe('Firestore stores on the emulator', { skip }, () => {
  let app: App;
  let db: Firestore;
  before(() => {
    app = initializeApp({ projectId: 'demo-facturador' }, `stores-${RUN}`);
    db = getFirestore(app, 'facturador');
  });
  after(async () => {
    await deleteApp(app);
  });

  const bundlesOf = (b: string) => db.collection('mailboxes').doc(b).collection('bundles');
  /** A bundle written straight to Firestore with the `at` a test needs. */
  const seedBundle = (b: string, id: string, ms: number) =>
    bundlesOf(b).doc(id).set({ registerId: REG, fromSeq: 1, toSeq: 1, iv: IV, ct: CT, at: ts(ms), expireAt: ts(ms + 1_000) });
  const ids = (page: { items: Array<{ id: string }> }) => page.items.map((x) => x.id);

  describe('firestoreStore', () => {
    let store: MailboxStore;
    before(() => {
      store = firestoreStore(db, () => T);
    });

    it('put creates a bundle once, then answers exists, and stamps at and expireAt', async () => {
      const b = box('put');
      const bundle = { registerId: REG, fromSeq: 1, toSeq: 3, iv: IV, ct: CT };
      assert.equal(await store.put(b, `${REG}-1-3`, bundle), 'created');
      assert.equal(await store.put(b, `${REG}-1-3`, bundle), 'exists');
      const doc = (await bundlesOf(b).doc(`${REG}-1-3`).get()).data() ?? {};
      assert.deepEqual({ registerId: doc['registerId'], fromSeq: doc['fromSeq'], toSeq: doc['toSeq'], iv: doc['iv'], ct: doc['ct'] }, bundle);
      assert.ok(doc['at'] instanceof Timestamp);
      assert.equal((doc['expireAt'] as Timestamp).toMillis(), T + 180 * 86_400_000);
    });

    it('list pages by at then id after a cursor, with more', async () => {
      const b = box('pages');
      await seedBundle(b, 'b-1-1', T);
      await seedBundle(b, 'a-1-1', T);
      await seedBundle(b, 'c-1-1', T + 1);
      const p1 = await store.list(b, null, 2);
      assert.deepEqual(ids(p1), ['a-1-1', 'b-1-1']);
      assert.equal(p1.more, true);
      assert.deepEqual(p1.items[0].at, atOfMillis(T));
      const p2 = await store.list(b, cursorAt(T, 'a-1-1'), 5);
      assert.deepEqual(ids(p2), ['b-1-1', 'c-1-1']);
      assert.equal(p2.more, false);
      assert.deepEqual(ids(await store.list(b, cursorAt(T + 1, 'c-1-1'), 5)), []);
    });

    it('list with overlap starts 5 s before the cursor, inclusive, with no id tiebreak', async () => {
      const b = box('overlap');
      await seedBundle(b, 'a-1-1', T + 999);
      await seedBundle(b, 'b-1-1', T + 1_000);
      await seedBundle(b, 'a-2-2', T + 6_000);
      await seedBundle(b, 'c-1-1', T + 6_000);
      await seedBundle(b, 'd-1-1', T + 9_000);
      assert.deepEqual(ids(await store.list(b, cursorAt(T + 6_000, 'c-1-1'), 50, 5_000)), ['b-1-1', 'a-2-2', 'c-1-1', 'd-1-1']);
      assert.deepEqual(ids(await store.list(b, cursorAt(T + 6_000, 'c-1-1'), 50)), ['d-1-1']);
    });

    it('a floor cursor (id "-") reads every bundle stamped at its time', async () => {
      const b = box('floor');
      await seedBundle(b, '0-1-1', T + 6_000);
      await seedBundle(b, 'c-1-1', T + 6_000);
      await seedBundle(b, 'z-1-1', T + 5_999);
      assert.deepEqual(ids(await store.list(b, cursorAt(T + 6_000, '-'), 50)), ['0-1-1', 'c-1-1']);
    });

    it("ensureBox records the oldest bundle's time, else server time, once; racing calls are fine", async () => {
      const withBundles = box('ensure-old');
      await seedBundle(withBundles, 'b-1-1', T + 5_000);
      await seedBundle(withBundles, 'a-1-1', T + 2_000);
      await Promise.all([store.ensureBox(withBundles), store.ensureBox(withBundles), store.ensureBox(withBundles)]);
      const doc = await db.collection('mailboxes').doc(withBundles).get();
      assert.equal((doc.get('createdAt') as Timestamp).toMillis(), T + 2_000);
      // Not rewritten once it exists, even if older bundles appear.
      await seedBundle(withBundles, 'z-1-1', T);
      await store.ensureBox(withBundles);
      assert.equal(await store.boxCreatedAt(withBundles), T + 2_000);

      const empty = box('ensure-new');
      const before = Date.now();
      await store.ensureBox(empty);
      const createdAt = await store.boxCreatedAt(empty);
      assert.ok(createdAt !== null && Math.abs(createdAt - before) < 60_000, `server time, got ${createdAt}`);
    });

    it('boxCreatedAt reads the box document, else the oldest bundle, else null', async () => {
      assert.equal(await store.boxCreatedAt(box('none')), null);
      const legacy = box('legacy');
      await seedBundle(legacy, 'b-1-1', T + 7_000);
      await seedBundle(legacy, 'a-1-1', T + 3_000);
      assert.equal(await store.boxCreatedAt(legacy), T + 3_000);
      const recorded = box('recorded');
      await db.collection('mailboxes').doc(recorded).set({ createdAt: ts(T - 9_000) });
      await seedBundle(recorded, 'a-1-1', T);
      assert.equal(await store.boxCreatedAt(recorded), T - 9_000);
    });
  });

  describe('firestoreSignalStore', () => {
    let store: SignalStore;
    before(() => {
      store = firestoreSignalStore(db, () => T);
    });
    const signalsOf = (b: string) => db.collection('mailboxes').doc(b).collection('signals');
    const roomRef = (id: string) => db.collection('pairings').doc(id);
    const roomSignalsOf = (id: string) => roomRef(id).collection('signals');
    const seedSignal = (b: string, id: string, ms: number) =>
      signalsOf(b).doc(id).set({ from: REG, to: '*', kind: 'hello', iv: IV, ct: CT, at: ts(ms), expireAt: ts(ms + SIGNAL_TTL_MS) });
    const seedRoomSignal = (r: string, id: string, ms: number) =>
      roomSignalsOf(r).doc(id).set({ side: 'joiner', kind: 'offer', iv: IV, ct: CT, at: ts(ms), gen: T, expireAt: ts(T + ROOM_TTL_MS) });

    it('putSignal stores the five fields, to "*" for null, a server timestamp and expireAt 2 minutes from now', async () => {
      const b = box('put-signal');
      const id = await store.putSignal(b, { from: REG, to: null, kind: 'hello', iv: IV, ct: CT });
      assert.match(id, /^[A-Za-z0-9]{20}$/);
      const doc = (await signalsOf(b).doc(id).get()).data() ?? {};
      assert.deepEqual(
        { from: doc['from'], to: doc['to'], kind: doc['kind'], iv: doc['iv'], ct: doc['ct'] },
        { from: REG, to: '*', kind: 'hello', iv: IV, ct: CT },
      );
      assert.ok(doc['at'] instanceof Timestamp);
      assert.equal((doc['expireAt'] as Timestamp).toMillis(), T + SIGNAL_TTL_MS);
      const listed = await store.listSignals(b, null, 0, 10);
      assert.deepEqual(listed.items.map((s) => [s.id, s.to, s.expireAt]), [[id, '*', T + SIGNAL_TTL_MS]]);
    });

    it('listSignals starts after the later of the cursor and the floor, exclusive', async () => {
      const b = box('signal-pages');
      await seedSignal(b, 's0', T);
      await seedSignal(b, 'sa', T + 1_000);
      await seedSignal(b, 'sb', T + 1_000);
      await seedSignal(b, 's2', T + 2_000);
      await seedSignal(b, 's3', T + 3_000);
      const since = T + 1_000;
      assert.deepEqual(ids(await store.listSignals(b, null, since, 10)), ['s2', 's3']);
      assert.deepEqual(ids(await store.listSignals(b, cursorAt(T, 's0'), since, 10)), ['s2', 's3']); // cursor before the floor
      assert.deepEqual(ids(await store.listSignals(b, cursorAt(T + 1_000, 'sa'), since, 10)), ['s2', 's3']); // at the floor
      assert.deepEqual(ids(await store.listSignals(b, cursorAt(T + 2_000, 's2'), since, 10)), ['s3']); // after the floor
      const one = await store.listSignals(b, null, T - 1, 1);
      assert.deepEqual(ids(one), ['s0']);
      assert.equal(one.more, true);
      assert.deepEqual(one.items[0].at, atOfMillis(T));
    });

    it('listRoomSignals starts after the cursor or at the floor, whichever is later, inclusive', async () => {
      const r = roomId('room-pages');
      await seedRoomSignal(r, 'r0', T);
      await seedRoomSignal(r, 'ra', T + 1_000);
      await seedRoomSignal(r, 'rb', T + 1_000);
      await seedRoomSignal(r, 'r2', T + 2_000);
      const since = T + 1_000;
      assert.deepEqual(ids(await store.listRoomSignals(r, null, since, 10)), ['ra', 'rb', 'r2']);
      assert.deepEqual(ids(await store.listRoomSignals(r, cursorAt(T, 'r0'), since, 10)), ['ra', 'rb', 'r2']);
      assert.deepEqual(ids(await store.listRoomSignals(r, cursorAt(T + 1_000, 'ra'), since, 10)), ['rb', 'r2']);
      assert.deepEqual(ids(await store.listRoomSignals(r, cursorAt(T + 2_000, 'r2'), since, 10)), []);
      const page = await store.listRoomSignals(r, null, T, 1);
      assert.deepEqual(page.items.map((s) => [s.id, s.side, s.kind, s.gen]), [['r0', 'joiner', 'offer', T]]);
      assert.equal(page.more, true);
    });

    it('openRoom creates, keeps for its box, refuses another box, and re-creates a closed or expired room with count 0', async () => {
      const r = roomId('open');
      const a = box('A');
      assert.deepEqual(await store.openRoom(r, a, T), { outcome: 'created', expireAt: T + ROOM_TTL_MS });
      const raw = (await roomRef(r).get()).data() ?? {};
      assert.deepEqual(
        { box: raw['box'], openedAt: (raw['openedAt'] as Timestamp).toMillis(), expireAt: (raw['expireAt'] as Timestamp).toMillis(), closed: raw['closed'], count: raw['count'] },
        { box: a, openedAt: T, expireAt: T + ROOM_TTL_MS, closed: false, count: 0 },
      );
      assert.deepEqual(await store.openRoom(r, a, T + 1_000), { outcome: 'kept', expireAt: T + ROOM_TTL_MS });
      assert.equal((await store.openRoom(r, box('B'), T + 2_000)).outcome, 'taken');
      assert.deepEqual(await store.getRoom(r), { box: a, openedAt: T, expireAt: T + ROOM_TTL_MS, closed: false, count: 0 });

      assert.equal(await store.putRoomSignal(r, 'joiner', null, { kind: 'offer', iv: IV, ct: CT }, T + 3_000), 'stored');
      assert.equal(await store.closeRoom(r, a), true);
      assert.equal((await store.getRoom(r))?.closed, true);
      // Closed: another box may take it now, and starts from zero.
      assert.deepEqual(await store.openRoom(r, box('B'), T + 4_000), { outcome: 'created', expireAt: T + 4_000 + ROOM_TTL_MS });
      assert.deepEqual(await store.getRoom(r), { box: box('B'), openedAt: T + 4_000, expireAt: T + 4_000 + ROOM_TTL_MS, closed: false, count: 0 });
      // Expired: re-created at the next open.
      const later = T + 4_000 + ROOM_TTL_MS;
      assert.equal((await store.openRoom(r, a, later - 1)).outcome, 'taken');
      assert.deepEqual(await store.openRoom(r, a, later), { outcome: 'created', expireAt: later + ROOM_TTL_MS });
    });

    it('closeRoom refuses an unknown room and a room of another box', async () => {
      const r = roomId('close');
      assert.equal(await store.closeRoom(r, box('A')), false);
      await store.openRoom(r, box('A'), T);
      assert.equal(await store.closeRoom(r, box('B')), false);
      assert.equal((await store.getRoom(r))?.closed, false);
      assert.equal(await store.closeRoom(r, box('A')), true);
      assert.equal(await store.closeRoom(r, box('A')), true);
    });

    it("putRoomSignal: only into an open room of the member's box, at most 20 even when requests race, tagged with the room's opening", async () => {
      const r = roomId('put');
      const a = box('A');
      const s = { kind: 'ice' as const, iv: IV, ct: CT };
      assert.equal(await store.putRoomSignal(r, 'joiner', null, s, T), 'closed'); // unknown
      await store.openRoom(r, a, T);
      assert.equal(await store.putRoomSignal(r, 'member', box('B'), s, T), 'closed'); // another box
      for (let i = 0; i < 15; i++) assert.equal(await store.putRoomSignal(r, i % 2 === 0 ? 'joiner' : 'member', i % 2 === 0 ? null : a, s, T + i), 'stored');
      const raced = await Promise.all(Array.from({ length: 8 }, (_, i) => store.putRoomSignal(r, 'joiner', null, s, T + 100 + i)));
      assert.deepEqual([...raced].sort(), ['full', 'full', 'full', 'stored', 'stored', 'stored', 'stored', 'stored']);
      assert.equal((await store.getRoom(r))?.count, 20);
      const docs = (await roomSignalsOf(r).get()).docs.map((d) => d.data());
      assert.equal(docs.length, 20);
      assert.ok(docs.every((d) => d['gen'] === T && (d['expireAt'] as Timestamp).toMillis() === T + ROOM_TTL_MS && d['at'] instanceof Timestamp));
      assert.deepEqual([...new Set(docs.map((d) => d['side']))].sort(), ['joiner', 'member']);
      // Expired and closed rooms take nothing.
      const e = roomId('put-expired');
      await store.openRoom(e, a, T);
      assert.equal(await store.putRoomSignal(e, 'joiner', null, s, T + ROOM_TTL_MS), 'closed');
      await store.closeRoom(e, a);
      assert.equal(await store.putRoomSignal(e, 'joiner', null, s, T + 1), 'closed');
    });

    it('a malformed room document is no room, and a room without a count counts as full', async () => {
      const bad = roomId('malformed');
      await roomRef(bad).set({ box: box('A'), openedAt: 'yesterday' });
      assert.equal(await store.getRoom(bad), null);
      assert.equal(await store.putRoomSignal(bad, 'joiner', null, { kind: 'offer', iv: IV, ct: CT }, T), 'closed');
      const countless = roomId('countless');
      await roomRef(countless).set({ box: box('A'), openedAt: ts(T), expireAt: ts(T + ROOM_TTL_MS), closed: false });
      assert.equal((await store.getRoom(countless))?.count, 20);
      assert.equal(await store.putRoomSignal(countless, 'joiner', null, { kind: 'offer', iv: IV, ct: CT }, T), 'full');
    });
  });
});
