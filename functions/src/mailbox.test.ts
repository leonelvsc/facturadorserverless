import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createMailbox, Cursor, MailboxRequest, MailboxStore, StoredBundle, StoredBundleWithMeta } from './mailbox';
import type { SignalStore } from './signals';
import { VerifyInput, VerifyResult } from './signature';
import { atOfMillis, compareAt, millisOf, minusMillis } from './wire';

const CUIT = '20111111112';
const REG = '3f2b8c1e-5a4d-4e6f-9b0a-1c2d3e4f5a6b';
const REG_B = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const IV = Buffer.alloc(12, 7).toString('base64');
const CT = Buffer.from('ciphertext').toString('base64');
const JSON_TYPE = 'application/json';
const BOX = `homo-${CUIT}`;
const DAY = 86_400_000;
/** 2027-01-15, the time of the memory store's first bundle. */
const T = 1_800_000_000_000;

/**
 * An in-memory store with the same ordering and ALREADY_EXISTS semantics as the Firestore one. Bundle reads go to
 * `calls`; the box document's (ensureBox, boxCreatedAt) to `boxCalls`.
 */
function memoryStore(clock: () => number = () => 0) {
  const boxes = new Map<string, Map<string, StoredBundleWithMeta>>();
  const created = new Map<string, number>();
  const calls: string[] = [];
  const boxCalls: string[] = [];
  let tick = 0;
  const sorted = (box: string) =>
    [...(boxes.get(box)?.values() ?? [])].sort((a, b) => compareAt(a.at, b.at) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const store: MailboxStore = {
    async put(box, id, b) {
      calls.push(`put ${box} ${id}`);
      const m = boxes.get(box) ?? new Map<string, StoredBundleWithMeta>();
      boxes.set(box, m);
      if (m.has(id)) return 'exists';
      m.set(id, { ...b, id, at: { seconds: 1_800_000_000 + Math.floor(tick / 2), nanos: (tick++ % 2) * 1_000_000 } });
      return 'created';
    },
    async list(box, after: Cursor | null, limit, overlapMs = 0) {
      calls.push(`list ${box} ${after ? `${after.seconds}:${after.nanos}:${after.id}` : '-'} ${limit}${overlapMs > 0 ? ` overlap=${overlapMs}` : ''}`);
      const all = sorted(box);
      let rest = all;
      if (after !== null && overlapMs > 0) {
        // From `at` ≥ the cursor's time − overlap, with no id tiebreak.
        const from = minusMillis(after, overlapMs);
        rest = all.filter((x) => compareAt(x.at, from) >= 0);
      } else if (after !== null) {
        rest = all.filter((x) => compareAt(x.at, after) > 0 || (compareAt(x.at, after) === 0 && x.id > after.id));
      }
      return { items: rest.slice(0, limit), more: rest.length > limit };
    },
    async ensureBox(box) {
      boxCalls.push(`ensure ${box}`);
      if (created.has(box)) return;
      const oldest = sorted(box)[0];
      created.set(box, oldest !== undefined ? millisOf(oldest.at) : clock());
    },
    async boxCreatedAt(box) {
      boxCalls.push(`createdAt ${box}`);
      const at = created.get(box);
      if (at !== undefined) return at;
      const oldest = sorted(box)[0];
      return oldest !== undefined ? millisOf(oldest.at) : null;
    },
  };
  /** Puts a bundle stored at `ms` straight into the box, as Firestore would hold it. */
  const seed = (box: string, id: string, ms: number) => {
    const m = boxes.get(box) ?? new Map<string, StoredBundleWithMeta>();
    boxes.set(box, m);
    m.set(id, { registerId: REG, fromSeq: 1, toSeq: 1, iv: IV, ct: CT, id, at: atOfMillis(ms) });
  };
  return { store, calls, boxCalls, boxes, created, seed };
}

/** The signal store the bundle tests never reach: every call is recorded and fails. */
function unusedSignals() {
  const calls: string[] = [];
  const no = (name: string) => async (): Promise<never> => {
    calls.push(name);
    throw new Error('unused');
  };
  const store: SignalStore = {
    putSignal: no('putSignal'),
    listSignals: no('listSignals'),
    getRoom: no('getRoom'),
    openRoom: no('openRoom'),
    closeRoom: no('closeRoom'),
    putRoomSignal: no('putRoomSignal'),
    listRoomSignals: no('listRoomSignals'),
  };
  return { store, calls };
}

function setup(
  opts: { verify?: (i: VerifyInput) => VerifyResult; ratePerMinute?: number; globalPerMinute?: number; failStore?: boolean; start?: number } = {},
) {
  let t = opts.start ?? 1_000_000;
  const mem = memoryStore(() => t);
  const signals = unusedSignals();
  const verified: VerifyInput[] = [];
  const logs: Array<Record<string, unknown>> = [];
  const boom = async (): Promise<never> => {
    throw new Error('boom: secret detail');
  };
  const store: MailboxStore = opts.failStore ? { put: boom, list: boom, ensureBox: boom, boxCreatedAt: boom } : mem.store;
  const mailbox = createMailbox({
    store,
    signals: signals.store,
    now: () => t,
    log: (e) => logs.push({ ...e }),
    verify: (i) => {
      verified.push(i);
      return opts.verify ? opts.verify(i) : { ok: true, signer: i.headers['x-relay-cert'] ?? 'cert-A', cuit: CUIT };
    },
    ratePerMinute: opts.ratePerMinute,
    globalPerMinute: opts.globalPerMinute,
  });
  return { mailbox, mem, signals, verified, logs, advance: (ms: number) => (t += ms) };
}

const payload = (o: Record<string, unknown> = {}) => ({ registerId: REG, fromSeq: 1, toSeq: 3, iv: IV, ct: CT, ...o });

const post = (o: Partial<MailboxRequest> & { json?: Record<string, unknown> } = {}): MailboxRequest => ({
  method: 'POST',
  path: `/api/sync/homo/${CUIT}/bundles`,
  body: JSON.stringify(o.json ?? payload()),
  ...o,
  headers: { 'content-type': JSON_TYPE, ...o.headers },
});

const get = (query = '', o: Partial<MailboxRequest> = {}): MailboxRequest => ({
  method: 'GET',
  path: `/api/sync/homo/${CUIT}/bundles${query}`,
  body: '',
  headers: {},
  ...o,
});

const json = (r: { body: string }) => JSON.parse(r.body) as Record<string, unknown>;

describe('mailbox POST', () => {
  it('stores a bundle: 201 with its id, then 200 with the same id when it is sent again', async () => {
    const { mailbox, mem } = setup();
    const first = await mailbox(post());
    assert.equal(first.status, 201);
    assert.deepEqual(json(first), { id: `${REG}-1-3` });
    assert.match(first.headers['Content-Type'], /^application\/json/);
    assert.equal(first.headers['Cache-Control'], 'no-store');
    const again = await mailbox(post());
    assert.equal(again.status, 200);
    assert.deepEqual(json(again), { id: `${REG}-1-3` });
    assert.deepEqual(mem.calls, [`put homo-${CUIT} ${REG}-1-3`, `put homo-${CUIT} ${REG}-1-3`]);
    assert.equal(mem.boxes.get(`homo-${CUIT}`)?.size, 1);
  });

  it('stores only the five bundle fields', async () => {
    const { mailbox, mem } = setup();
    await mailbox(post({ json: payload({ extra: 'x', at: 'y' }) }));
    const stored = mem.boxes.get(`homo-${CUIT}`)?.get(`${REG}-1-3`) as unknown as StoredBundle & Record<string, unknown>;
    assert.deepEqual(
      { registerId: stored.registerId, fromSeq: stored.fromSeq, toSeq: stored.toSeq, iv: stored.iv, ct: stored.ct },
      payload(),
    );
    assert.equal(stored['extra'], undefined);
  });

  it('uses the prod box for the prod environment', async () => {
    const { mailbox, mem } = setup();
    assert.equal((await mailbox(post({ path: `/api/sync/prod/${CUIT}/bundles` }))).status, 201);
    assert.deepEqual(mem.calls, [`put prod-${CUIT} ${REG}-1-3`]);
  });

  it('400 for bad JSON, a non-object body and invalid fields', async () => {
    const { mailbox, mem } = setup();
    const bad: Array<[string, MailboxRequest]> = [
      ['bad json', post({ body: '{nope' })],
      ['array', post({ body: '[]' })],
      ['null', post({ body: 'null' })],
      ['non-uuid registerId', post({ json: payload({ registerId: 'not-a-uuid' }) })],
      ['uppercase uuid', post({ json: payload({ registerId: REG.toUpperCase() }) })],
      ['fromSeq 0', post({ json: payload({ fromSeq: 0 }) })],
      ['fromSeq float', post({ json: payload({ fromSeq: 1.5 }) })],
      ['fromSeq string', post({ json: payload({ fromSeq: '1' }) })],
      ['toSeq < fromSeq', post({ json: payload({ fromSeq: 5, toSeq: 4 }) })],
      ['range of 10000', post({ json: payload({ fromSeq: 1, toSeq: 10_001 }) })],
      ['toSeq unsafe', post({ json: payload({ fromSeq: 1, toSeq: 2 ** 60 }) })],
      ['iv 11 bytes', post({ json: payload({ iv: Buffer.alloc(11).toString('base64') }) })],
      ['iv 13 bytes', post({ json: payload({ iv: Buffer.alloc(13).toString('base64') }) })],
      ['iv not base64', post({ json: payload({ iv: '!!!!!!!!!!!!!!!!' }) })],
      ['iv missing', post({ json: { registerId: REG, fromSeq: 1, toSeq: 3, ct: CT } })],
      ['empty ct', post({ json: payload({ ct: '' }) })],
      ['ct not base64', post({ json: payload({ ct: 'not base64!' }) })],
      ['ct not a string', post({ json: payload({ ct: 5 }) })],
    ];
    for (const [name, r] of bad) {
      const res = await mailbox(r);
      assert.equal(res.status, 400, name);
      assert.deepEqual(json(res), { error: 'bad_request' }, name);
    }
    assert.deepEqual(mem.calls, []);
  });

  it('accepts a range of 9999 events beyond the first (toSeq - fromSeq 9999)', async () => {
    const { mailbox } = setup();
    const res = await mailbox(post({ json: payload({ fromSeq: 1, toSeq: 10_000 }) }));
    assert.equal(res.status, 201);
    assert.deepEqual(json(res), { id: `${REG}-1-10000` });
  });

  it("POST records the box's creation time once: the oldest bundle's time, else now", async () => {
    const s = setup({ start: T });
    await s.mailbox(post());
    s.advance(1_000);
    await s.mailbox(post({ json: payload({ fromSeq: 4, toSeq: 4 }) }));
    assert.deepEqual(s.mem.boxCalls, [`ensure ${BOX}`]);
    assert.equal(s.mem.created.get(BOX), T);
    // A box that already held bundles before boxes recorded their creation takes its oldest bundle's time.
    const p = setup({ start: T + 60_000 });
    p.mem.seed(BOX, 'b-1-1', T - 5_000);
    p.mem.seed(BOX, 'a-1-1', T - 9_000);
    assert.equal((await p.mailbox(post())).status, 201);
    assert.equal(p.mem.created.get(BOX), T - 9_000);
    // Each box once, on this instance.
    await p.mailbox(post({ path: `/api/sync/prod/${CUIT}/bundles` }));
    await p.mailbox(post({ path: `/api/sync/prod/${CUIT}/bundles`, json: payload({ fromSeq: 9, toSeq: 9 }) }));
    assert.deepEqual(p.mem.boxCalls, [`ensure ${BOX}`, `ensure prod-${CUIT}`]);
    assert.equal(p.mem.created.get(`prod-${CUIT}`), T + 60_000);
  });

  it('415 for a non-JSON content type and 413 over 512 KiB', async () => {
    const { mailbox, mem } = setup();
    assert.equal((await mailbox(post({ headers: { 'content-type': 'text/xml' } }))).status, 415);
    assert.equal((await mailbox(post({ headers: { 'content-type': '' } }))).status, 415);
    assert.equal((await mailbox(post({ headers: { 'content-type': 'application/json; charset=utf-8' } }))).status, 201);
    const big = post({ body: JSON.stringify(payload({ ct: 'A'.repeat(512 * 1024) })) });
    assert.equal((await mailbox(big)).status, 413);
    assert.equal(mem.calls.length, 1);
  });
});

describe('mailbox GET', () => {
  async function seeded() {
    const s = setup();
    await s.mailbox(post({ json: payload({ fromSeq: 1, toSeq: 3 }) }));
    await s.mailbox(post({ json: payload({ registerId: REG_B, fromSeq: 1, toSeq: 2 }) }));
    await s.mailbox(post({ json: payload({ fromSeq: 4, toSeq: 4 }) }));
    return s;
  }

  it('returns bundles in order with the cursor of the last one and more=false', async () => {
    const { mailbox } = await seeded();
    const res = await mailbox(get());
    assert.equal(res.status, 200);
    const body = json(res) as { bundles: Array<Record<string, unknown>>; cursor: string; more: boolean };
    assert.deepEqual(
      body.bundles.map((b) => b['id']),
      [`${REG}-1-3`, `${REG_B}-1-2`, `${REG}-4-4`],
    );
    assert.deepEqual(Object.keys(body.bundles[0]).sort(), ['at', 'ct', 'fromSeq', 'id', 'iv', 'registerId', 'toSeq']);
    assert.equal(body.bundles[0]['at'], new Date(1_800_000_000_000).toISOString());
    assert.equal(body.bundles[1]['at'], new Date(1_800_000_000_000 + 1).toISOString());
    assert.equal(body.more, false);
    assert.match(body.cursor, /^1800000001\.0\./);
    assert.equal(body.cursor, '1800000001.0.' + `${REG}-4-4`);
    // `<seconds>.<nanos>.<id>`: nothing in it is ever percent-encoded, so the path the client signs is the one that
    // arrives, whatever the proxies in between do with %3A.
    assert.equal(encodeURIComponent(body.cursor), body.cursor);
  });

  it('pages with after and limit', async () => {
    const { mailbox, mem } = await seeded();
    const p1 = json(await mailbox(get('?limit=1'))) as { bundles: Array<{ id: string }>; cursor: string; more: boolean };
    assert.deepEqual(p1.bundles.map((b) => b.id), [`${REG}-1-3`]);
    assert.equal(p1.more, true);
    const p2 = json(await mailbox(get(`?after=${encodeURIComponent(p1.cursor)}&limit=1`))) as typeof p1;
    assert.deepEqual(p2.bundles.map((b) => b.id), [`${REG_B}-1-2`]);
    assert.equal(p2.more, true);
    const p3 = json(await mailbox(get(`?after=${p2.cursor}&limit=5`))) as typeof p1;
    assert.deepEqual(p3.bundles.map((b) => b.id), [`${REG}-4-4`]);
    assert.equal(p3.more, false);
    assert.ok(mem.calls.some((c) => c === `list homo-${CUIT} 1800000000:0:${REG}-1-3 1`));
  });

  it('an empty mailbox gives no bundles, a cursor of a minute ago and more=false; with a later cursor it keeps it', async () => {
    const { mailbox } = setup();
    // The clock is at 1,000,000 ms: a minute before is 940 s, with the smallest id.
    assert.deepEqual(json(await mailbox(get())), { bundles: [], cursor: '940.0.-', more: false });
    const c = '1800000000.0.abc-1-1';
    assert.deepEqual(json(await mailbox(get(`?after=${c}`))), { bundles: [], cursor: c, more: false });
  });

  it('defaults to 50 bundles and accepts 1..100 only', async () => {
    const { mailbox, mem } = setup();
    await mailbox(get());
    await mailbox(get('?limit=100'));
    await mailbox(get('?limit=1'));
    assert.deepEqual(
      mem.calls.map((c) => c.split(' ')[3]),
      ['50', '100', '1'],
    );
    for (const q of [
      '?limit=0', '?limit=101', '?limit=abc', '?limit=', '?limit=1.5', '?limit=-1', '?after=nope', '?after=', '?after=1.2',
      '?after=1800000000:0:a-1-1', '?after=1800000000.1000000000.a-1-1', '?after=1800000000.0.a.1', '?limit=1&limit=2',
    ]) {
      const res = await mailbox(get(q));
      assert.equal(res.status, 400, q);
      assert.deepEqual(json(res), { error: 'bad_request' }, q);
    }
    assert.equal(mem.calls.length, 3);
  });

  it('ignores unknown query parameters', async () => {
    const { mailbox } = setup();
    assert.equal((await mailbox(get('?x=1'))).status, 200);
  });

  it('GET with overlap=1 starts 5 s before the cursor and returns the cursor of the last bundle', async () => {
    const { mailbox, mem } = setup();
    mem.seed(BOX, 'a-1-1', T + 999); // 5.001 s before the cursor
    mem.seed(BOX, 'b-1-1', T + 1_000); // exactly 5 s before
    mem.seed(BOX, 'a-2-2', T + 6_000); // the cursor's time, an id before the cursor's
    mem.seed(BOX, 'c-1-1', T + 6_000); // the cursor
    mem.seed(BOX, 'd-1-1', T + 9_000);
    const cursor = `${(T + 6_000) / 1000}.0.c-1-1`;
    const res = await mailbox(get(`?after=${cursor}&overlap=1`));
    assert.equal(res.status, 200);
    const body = json(res) as { bundles: Array<{ id: string }>; cursor: string; more: boolean };
    assert.deepEqual(body.bundles.map((b) => b.id), ['b-1-1', 'a-2-2', 'c-1-1', 'd-1-1']);
    assert.equal(body.cursor, `${(T + 9_000) / 1000}.0.d-1-1`);
    assert.equal(body.more, false);
    assert.equal(mem.calls.at(-1), `list ${BOX} ${(T + 6_000) / 1000}:0:c-1-1 50 overlap=5000`);
    // Without it, only what follows the cursor.
    const plain = json(await mailbox(get(`?after=${cursor}`))) as typeof body;
    assert.deepEqual(plain.bundles.map((b) => b.id), ['d-1-1']);
    // Without a cursor there is nothing to overlap.
    const first = json(await mailbox(get('?overlap=1&limit=2'))) as typeof body;
    assert.deepEqual(first.bundles.map((b) => b.id), ['a-1-1', 'b-1-1']);
    assert.equal(mem.calls.at(-1), `list ${BOX} - 2`);
  });

  it('400 for overlap other than 1', async () => {
    const { mailbox, mem } = setup();
    for (const q of ['?overlap=0', '?overlap=2', '?overlap=true', '?overlap=', '?overlap=01', '?overlap=1&overlap=1']) {
      const res = await mailbox(get(`${q}&after=1800000000.0.a-1-1`));
      assert.equal(res.status, 400, q);
      assert.deepEqual(json(res), { error: 'bad_request' }, q);
    }
    assert.deepEqual(mem.calls, []);
  });

  it('410 cursor_expired with X-Relay-Error for a cursor older than 180 days', async () => {
    const { mailbox, mem } = setup({ start: T + 180 * DAY + 1_000 });
    for (const q of ['?after=1800000000.0.a-1-1', '?after=1800000000.0.a-1-1&overlap=1', '?after=1.0.a-1-1&limit=5']) {
      const res = await mailbox(get(q));
      assert.equal(res.status, 410, q);
      assert.equal(res.headers['X-Relay-Error'], 'cursor_expired', q);
      assert.deepEqual(json(res), { error: 'cursor_expired' }, q);
    }
    assert.deepEqual(mem.calls, []);
    // 180 days less a second: still served.
    assert.equal((await mailbox(get(`?after=${T / 1000 + 2}.0.a-1-1`))).status, 200);
    assert.equal((await mailbox(get(`?after=${T / 1000 + 2}.0.a-1-1&overlap=1`))).status, 200);
  });

  it('410 for an empty cursor on a box created more than 180 days ago; 200 for a younger or empty box', async () => {
    const old = setup({ start: T });
    await old.mailbox(post());
    old.advance(180 * DAY + 1);
    const res = await old.mailbox(get());
    assert.equal(res.status, 410);
    assert.equal(res.headers['X-Relay-Error'], 'cursor_expired');
    assert.deepEqual(json(res), { error: 'cursor_expired' });
    assert.equal((await old.mailbox(get('?overlap=1'))).status, 410);
    assert.ok(!old.mem.calls.some((c) => c.startsWith('list')));
    // Exactly 180 days old: served.
    const young = setup({ start: T });
    await young.mailbox(post());
    young.advance(180 * DAY);
    assert.equal((await young.mailbox(get())).status, 200);
    // A box without its document (written before boxes recorded their creation): its oldest bundle's time.
    const legacy = setup({ start: T + 181 * DAY });
    legacy.mem.seed(BOX, 'a-1-1', T);
    assert.equal((await legacy.mailbox(get())).status, 410);
    assert.deepEqual(legacy.mem.boxCalls, [`createdAt ${BOX}`]);
    // An empty box has no history to lose.
    const empty = setup({ start: T + 1_000 * DAY });
    assert.deepEqual(json(await empty.mailbox(get())), { bundles: [], cursor: `${(T + 1_000 * DAY - 60_000) / 1000}.0.-`, more: false });
  });

  it('a final page moves the cursor up to a minute ago, so a quiet box never ages a pulling register into 410', async () => {
    const s = setup({ start: T });
    s.mem.seed(BOX, 'a-1-1', T);
    s.advance(120_000);
    const first = json(await s.mailbox(get())) as { bundles: Array<{ id: string }>; cursor: string; more: boolean };
    assert.deepEqual(first.bundles.map((b) => b.id), ['a-1-1']);
    // The last bundle is two minutes old: the cursor is the minute-ago floor, with the smallest id.
    assert.equal(first.cursor, `${(T + 60_000) / 1000}.0.-`);
    const stale = `${T / 1000}.0.a-1-1`;
    // A register pulls every 30 days the way the client does, starting each cycle with overlap: never 410.
    let cursor = first.cursor;
    for (let day = 30; day <= 210; day += 30) {
      s.advance(30 * DAY);
      for (const q of [`?after=${cursor}&overlap=1`, `?after=${cursor}`]) {
        const res = await s.mailbox(get(q));
        assert.equal(res.status, 200, `day ${day} ${q}`);
        const body = json(res) as typeof first;
        assert.deepEqual(body.bundles, [], `day ${day} ${q}`);
        assert.equal(body.more, false);
        const floor = atOfMillis(T + 60_000 + day * DAY);
        assert.equal(body.cursor, `${floor.seconds}.${floor.nanos}.-`, `day ${day} ${q}`);
        cursor = body.cursor;
      }
    }
    // One that did not pull for those days, with its old cursor, still gets 410.
    const res = await s.mailbox(get(`?after=${stale}&overlap=1`));
    assert.equal(res.status, 410);
    assert.equal(res.headers['X-Relay-Error'], 'cursor_expired');
  });

  it('a final page keeps a cursor later than a minute ago, and a page with more never moves past its last bundle', async () => {
    const s = setup({ start: T + 30_000 });
    s.mem.seed(BOX, 'a-1-1', T);
    s.mem.seed(BOX, 'b-1-1', T + 20_000); // 10 s ago
    const one = json(await s.mailbox(get('?limit=1'))) as { bundles: Array<{ id: string }>; cursor: string; more: boolean };
    assert.equal(one.more, true);
    assert.equal(one.cursor, `${T / 1000}.0.a-1-1`);
    const rest = json(await s.mailbox(get(`?after=${one.cursor}`))) as typeof one;
    assert.deepEqual(rest.bundles.map((b) => b.id), ['b-1-1']);
    assert.equal(rest.more, false);
    assert.equal(rest.cursor, `${(T + 20_000) / 1000}.0.b-1-1`);
    // A cursor later than a minute ago is kept as is.
    const later = `${(T + 50_000) / 1000}.0.z-1-1`;
    assert.equal((json(await s.mailbox(get(`?after=${later}`))) as typeof one).cursor, later);
  });
});

describe('mailbox certificate gate', () => {
  it('signs over sync-<env>, "METHOD path?query", the body for POST and an empty body for GET', async () => {
    const { mailbox, verified } = setup();
    const p = post({ headers: { 'content-type': JSON_TYPE, 'x-relay-cert': 'c', 'x-relay-time': '1', 'x-relay-signature': 's' } });
    await mailbox(p);
    await mailbox(get('?after=1800000000.0.a-1-1&limit=2', { path: `/api/sync/prod/${CUIT}/bundles?after=1800000000.0.a-1-1&limit=2` }));
    assert.equal(verified.length, 2);
    assert.equal(verified[0].target, 'sync-homo');
    assert.equal(verified[0].soapAction, `POST /api/sync/homo/${CUIT}/bundles`);
    assert.equal(verified[0].body, p.body);
    assert.equal(verified[0].now, 1_000_000);
    assert.equal(verified[0].headers['x-relay-cert'], 'c');
    assert.equal(verified[1].target, 'sync-prod');
    assert.equal(verified[1].soapAction, `GET /api/sync/prod/${CUIT}/bundles?after=1800000000.0.a-1-1&limit=2`);
    assert.equal(verified[1].body, '');
  });

  it('401 with X-Relay-Error when the signature is refused, without touching the store', async () => {
    const { mailbox, mem, logs } = setup({ verify: () => ({ ok: false, reason: 'bad_signature' }) });
    for (const r of [post(), get()]) {
      const res = await mailbox(r);
      assert.equal(res.status, 401);
      assert.equal(res.headers['X-Relay-Error'], 'bad_signature');
      assert.deepEqual(json(res), { error: 'bad_signature' });
    }
    assert.deepEqual(mem.calls, []);
    assert.deepEqual(mem.boxCalls, []);
    assert.deepEqual(logs.map((l) => l['reason']), ['bad_signature', 'bad_signature']);
  });

  it('401 cuit_mismatch when the certificate CUIT is another one or absent, without touching the store', async () => {
    for (const cuit of ['20999999995', null]) {
      const { mailbox, mem } = setup({ verify: () => ({ ok: true, signer: 'cert-A', cuit }) });
      for (const r of [post(), get()]) {
        const res = await mailbox(r);
        assert.equal(res.status, 401);
        assert.equal(res.headers['X-Relay-Error'], 'cuit_mismatch');
        assert.deepEqual(json(res), { error: 'cuit_mismatch' });
      }
      assert.deepEqual(mem.calls, []);
    }
  });

  it('checks the cuit of each request path, not only the first', async () => {
    const { mailbox, mem } = setup();
    assert.equal((await mailbox(post({ path: '/api/sync/homo/20999999995/bundles' }))).status, 401);
    assert.deepEqual(mem.calls, []);
  });
});

describe('mailbox routing and limits', () => {
  it('404 for another environment, a 10-digit cuit, a 12-digit cuit or any other suffix', async () => {
    const { mailbox, verified } = setup();
    for (const path of [
      `/api/sync/test/${CUIT}/bundles`,
      '/api/sync/homo/2011111111/bundles',
      '/api/sync/homo/201111111123/bundles',
      `/api/sync/homo/${CUIT}/bundles/x`,
      `/api/sync/homo/${CUIT}/other`,
      `/api/sync/homo/${CUIT}`,
      `/api/sync/homo/${CUIT}/bundles/`,
      `/api/afip/wsfe-homo`,
      '/',
    ]) {
      assert.equal((await mailbox(post({ path }))).status, 404, path);
    }
    assert.equal(verified.length, 0);
  });

  it('405 for any method other than POST and GET', async () => {
    const { mailbox, verified } = setup();
    for (const method of ['PUT', 'PATCH', 'OPTIONS', 'HEAD']) {
      assert.equal((await mailbox(post({ method }))).status, 405, method);
      assert.equal((await mailbox(post({ method, path: `/api/sync/homo/${CUIT}/signals` }))).status, 405, `signals ${method}`);
    }
    assert.equal(verified.length, 0);
  });

  it('405 for DELETE on bundles and signals', async () => {
    const { mailbox, verified, mem, signals, logs } = setup();
    for (const path of [`/api/sync/homo/${CUIT}/bundles`, `/api/sync/prod/${CUIT}/signals`]) {
      const res = await mailbox({ method: 'DELETE', path, body: '', headers: {} });
      assert.equal(res.status, 405, path);
      assert.deepEqual(json(res), { error: 'method_not_allowed' }, path);
    }
    assert.equal(verified.length, 0);
    assert.deepEqual(mem.calls, []);
    assert.deepEqual(signals.calls, []);
    assert.deepEqual(logs.map((l) => [l['env'], l['route'], l['status']]), [
      ['homo', 'bundles', 405],
      ['prod', 'signals', 405],
    ]);
  });

  it('403 for a foreign Origin, accepted for the allowed ones', async () => {
    const { mailbox, verified } = setup();
    assert.equal((await mailbox(get('', { headers: { origin: 'https://evil.example' } }))).status, 403);
    assert.equal(verified.length, 0);
    for (const origin of ['https://facturador.franchelli.dev', 'http://localhost:4200']) {
      assert.equal((await mailbox(get('', { headers: { origin } }))).status, 200, origin);
    }
  });

  it('429 past 120 requests a minute from one signer, and the window slides', async () => {
    const { mailbox, advance } = setup({ globalPerMinute: 10_000 });
    for (let i = 0; i < 120; i++) assert.equal((await mailbox(get())).status, 200, String(i));
    const limited = await mailbox(get());
    assert.equal(limited.status, 429);
    assert.deepEqual(json(limited), { error: 'rate_limited' });
    // Another signer is not affected.
    assert.equal((await mailbox(get('', { headers: { 'x-relay-cert': 'cert-B' } }))).status, 200);
    advance(60_000);
    assert.equal((await mailbox(get())).status, 200);
  });

  it('429 past the per-environment cap across signers, per environment', async () => {
    const { mailbox } = setup({ globalPerMinute: 3 });
    for (let i = 0; i < 3; i++) assert.equal((await mailbox(get('', { headers: { 'x-relay-cert': `c${i}` } }))).status, 200);
    assert.equal((await mailbox(get('', { headers: { 'x-relay-cert': 'c9' } }))).status, 429);
    const prod = get('', { path: `/api/sync/prod/${CUIT}/bundles`, headers: { 'x-relay-cert': 'c9' } });
    assert.equal((await mailbox(prod)).status, 200);
  });

  it('refused requests do not count against the limits', async () => {
    let allow = false;
    const { mailbox } = setup({ ratePerMinute: 1, verify: () => (allow ? { ok: true, signer: 'cert-A', cuit: CUIT } : { ok: false, reason: 'bad_signature' }) });
    for (let i = 0; i < 5; i++) assert.equal((await mailbox(get())).status, 401);
    allow = true;
    assert.equal((await mailbox(get())).status, 200);
    assert.equal((await mailbox(get())).status, 429);
  });

  it('500 store_error when the store fails, without leaking the error', async () => {
    const { mailbox, logs } = setup({ failStore: true });
    for (const r of [post(), get()]) {
      const res = await mailbox(r);
      assert.equal(res.status, 500);
      assert.deepEqual(json(res), { error: 'store_error' });
    }
    assert.ok(!JSON.stringify(logs).includes('secret'));
  });
});

describe('mailbox logs', () => {
  it('log only env, route, status, ms, count and reason', async () => {
    const { mailbox, logs, advance } = setup();
    await mailbox(post());
    await mailbox(get());
    await mailbox(post({ headers: { 'content-type': 'text/plain' } }));
    await mailbox(get('?limit=0'));
    advance(1);
    assert.ok(logs.length >= 4);
    const allowed = new Set(['env', 'route', 'status', 'ms', 'count', 'reason']);
    for (const l of logs) {
      for (const k of Object.keys(l)) assert.ok(allowed.has(k), `unexpected key ${k}`);
      assert.ok('env' in l && 'route' in l && 'status' in l && 'ms' in l && 'count' in l);
    }
    assert.deepEqual(
      logs.slice(0, 2).map((l) => [l['env'], l['route'], l['status'], l['count']]),
      [
        ['homo', 'bundles', 201, 1],
        ['homo', 'bundles', 200, 1],
      ],
    );
    const text = JSON.stringify(logs);
    for (const secret of [IV, CT, REG, CUIT]) assert.ok(!text.includes(secret), `log leaks ${secret}`);
  });
});
