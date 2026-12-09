/// <reference types="node" />
import { createPrivateKey, sign } from 'node:crypto';
import type { RemoteEvent } from '../../data/repos/sync-apply';
import type { Snapshot } from '../../data/repos/sync-repo';
import { canonicalJson, signEvents, verifyEvents } from '../register-identity';
import type { SyncEvent } from '../sync-types';
import { TEST_IDS, testIdentity, testKey } from '../test-registers.spec-util';
import { MAX_MESSAGE_BYTES } from './frames';
import type { LinkState, LiveLink } from './link';
import { parseLiveMessage } from './live-messages';
import {
  MAX_SNAPSHOT_MESSAGE_BYTES,
  type PairingInfo,
  SNAPSHOT_CHUNK,
  SNAPSHOT_IDLE_MS,
  SnapshotError,
  type SnapshotMessage,
  SnapshotReceiver,
  type SnapshotSink,
  sendSnapshot,
  signSnapshot,
} from './snapshot';

const [A, B, C] = TEST_IDS;
/** Transfer ids (ruling C4): every message of a transfer echoes its begin's. */
const T1 = '6f1c1b8e-0000-4000-8000-0000000000f1';
const T2 = '6f1c1b8e-0000-4000-8000-0000000000f2';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const BASE_MS = Date.UTC(2026, 11, 7, 12, 0, 0);
const utf8 = new TextEncoder();

const hlc = (n: number, register = A) => `${String(BASE_MS + n).padStart(15, '0')}.000000.${register}`;
/** `register`'s event with its proof, signed by node:crypto: written out here, so the format cannot change unnoticed. */
const signed = (register: string, e: SyncEvent): RemoteEvent => {
  const { seed, publicKey } = testKey(register);
  const key = createPrivateKey({ key: Buffer.from(`302e020100300506032b657004220420${seed}`, 'hex'), format: 'der', type: 'pkcs8' });
  const message = `facturador-event-v1|${canonicalJson([register, e.seq, e.hlc, e.kind, e.entityId, e.payload])}`;
  const sig = Buffer.concat([Buffer.from(publicKey, 'hex'), sign(null, Buffer.from(message), key)]).toString('base64');
  return { registerId: register, event: { ...e, sig } };
};
const registerEvent = (register: string, seq: number): RemoteEvent =>
  signed(register, { seq, hlc: hlc(seq, register), kind: 'register', entityId: register, payload: { name: `Caja ${register.slice(0, 1)}`, puntoVenta: 3 } });
const id = (n: number) => `6f1c1b8e-0000-4000-8000-${String(n).padStart(12, '0')}`;
/** Row event `n`: a product with its column clocks, `extra` replacing fields of its payload. */
const productRow = (n: number, extra: Record<string, unknown> = {}): RemoteEvent => {
  const payload: Record<string, unknown> = {
    id: id(n),
    code: `P-${n}`,
    barcode: null,
    description: `Producto ${n}`,
    price: 1000 + n,
    iva_kind: 'gravado',
    iva_id: 5,
    category: null,
    active: true,
    created_at: '2026-12-07T12:00:00.000+00:00',
    ...extra,
  };
  const clocks = Object.fromEntries(Object.keys(payload).filter((k) => k !== 'id').map((k) => [k, hlc(n)]));
  return signed(A, { seq: n, kind: 'product', entityId: id(n), hlc: hlc(n), payload: { ...payload, clocks } });
};
/** Row event `n` at its smallest: a product of three fields, no clocks (about 400 bytes). */
const smallRow = (n: number): RemoteEvent => signed(A, { seq: n, kind: 'product', entityId: id(n), hlc: hlc(n), payload: { id: id(n), code: `P-${n}`, price: n } });
/**
 * Invoice row `n` at its largest in practice: a long receiver name with accents, AFIP's QR link, several observations
 * and errors, a review note, three IVA rates.
 */
const largeInvoiceRow = (n: number): RemoteEvent => signed(A, {
  seq: n,
  kind: 'invoice',
  entityId: id(n),
  hlc: hlc(n),
  payload: {
    id: id(n),
    kind: 'factura',
    letter: 'A',
    cbte_tipo: 1,
    pto_vta: 3,
    nro: 10_000_000 + n,
    cbte_fch: '2026-12-07',
    status: 'authorized',
    environment: 'prod',
    doc_tipo: 80,
    doc_nro: '30712345678',
    condicion_iva_receptor_id: 1,
    receiver_name: 'Compañía Distribuidora de Artículos de Almacén y Señalización del Noroeste Argentino S.A.'.repeat(2),
    total: 123_456_789.12,
    neto: 102_030_404.23,
    iva: 21_426_384.89,
    exento: 0,
    no_gravado: 0,
    alicuotas: [
      { ivaId: 5, base: 9_000_000_000, importe: 1_890_000_000 },
      { ivaId: 4, base: 1_000_000_000, importe: 105_000_000 },
      { ivaId: 6, base: 203_040_423, importe: 54_820_914 },
    ],
    cae: '76123456789012',
    cae_vto: '2026-12-17',
    observations: Array.from({ length: 5 }, (_, i) => ({ code: 10_000 + i, msg: `Observación ${i}: el comprobante se autorizó con observaciones del régimen de información. `.repeat(3) })),
    errors: Array.from({ length: 3 }, (_, i) => ({ code: 600 + i, msg: 'Error de validación recibido antes del reintento con éxito. '.repeat(3) })),
    qr_url: `https://www.afip.gob.ar/fe/qr/?p=${'eyJ2ZXIiOjEsImZlY2hhIjoiMjAyNi0xMi0wNyIsImN1aXQiOjIwMTExMTExMTEyfQ'.repeat(6)}`,
    review_note: 'Revisado por la encargada: coincide con el ticket impreso y con el cierre de caja del día. '.repeat(5),
    associated_invoice_id: null,
    created_at: '2026-12-07T12:00:00.000+00:00',
  },
});

const typeOf = (m: unknown) => (m as { type: string }).type;
const bytesOf = (m: unknown) => utf8.encode(JSON.stringify(m)).length;
/** The largest message a snapshot sends: 512 KiB, so one takes about 4 s at 1 Mbps and never holds back a pong for 15 s. */
const LIMIT = 512 * 1024;

/** A LiveLink that keeps a JSON clone of every message it is given. */
class RecordingLink implements LiveLink {
  readonly peerId = B;
  readonly session = 'session';
  state: LinkState = 'open';
  readonly sent: unknown[] = [];
  onMessage: ((message: unknown) => void) | null = null;
  onState: ((s: LinkState) => void) | null = null;

  send(message: unknown): Promise<void> {
    this.sent.push(JSON.parse(JSON.stringify(message)));
    return Promise.resolve();
  }

  close(): void {
    this.state = 'closed';
  }
}

const snapshotOf = (rows: RemoteEvent[], registers = [A, B, C]): Snapshot => ({
  from: A,
  vector: { [A]: 7, [B]: 3, [C]: 2 },
  cursor: '1765000000.0.abc',
  registerEvents: registers.map((r, i) => registerEvent(r, i + 1)),
  rows,
});

/** A sink that records each call in order (with when it started and ended), each taking `delay()` to finish. */
function recordingSink(delay: () => Promise<void> = () => Promise.resolve()) {
  const calls: string[] = [];
  let busy = false;
  let overlapped = false;
  const run = async (name: string) => {
    if (busy) overlapped = true;
    busy = true;
    calls.push(name);
    await delay();
    busy = false;
  };
  const sink: SnapshotSink = {
    begin: (m) => run(`begin:${m.rows}`),
    registers: (events) => run(`registers:${events.length}`),
    rows: (rows) => run(`rows:${rows.length}`),
    end: () => run('end'),
  };
  return { sink, calls, overlapped: () => overlapped };
}

const begin = (rows = 0, transfer = T1): Extract<SnapshotMessage, { type: 'snapshot-begin' }> => ({
  type: 'snapshot-begin',
  transfer,
  from: A,
  fromName: 'Caja 1',
  vector: { [A]: 7 },
  cursor: null,
  rows,
  pairing: null,
});
const rowsOf = (rows: RemoteEvent[], transfer = T1): SnapshotMessage => ({ type: 'snapshot-rows', transfer, rows });
const registersOf = (events: RemoteEvent[], transfer = T1): SnapshotMessage => ({ type: 'snapshot-registers', transfer, events });
const end = (transfer = T1): SnapshotMessage => ({ type: 'snapshot-end', transfer });
const transferOf = (m: unknown) => (m as { transfer: string }).transfer;

/** Whether `p` has settled, after the microtasks queued so far ran. */
async function outcome(p: Promise<void>): Promise<'pending' | 'resolved' | SnapshotError | unknown> {
  let state: 'pending' | 'resolved' | unknown = 'pending';
  p.then(
    () => (state = 'resolved'),
    (e: unknown) => (state = e),
  );
  for (let i = 0; i < 20; i++) await Promise.resolve();
  return state;
}

describe('snapshot transfer', () => {
  it('1,200 rows and 3 registers go as begin, one registers message, rows of 500, 500 and 200, then end', async () => {
    const link = new RecordingLink();
    const snap = snapshotOf(Array.from({ length: 1_200 }, (_, i) => smallRow(i + 1)));
    const pairing: PairingInfo = {
      empresa: { cuit: '20111111112', razonSocial: 'Almacén Don José', condicionIva: 'RI', domicilio: 'Av. Siempre Viva 742', inicioActividades: '2020-03-01', iibb: '901-123456-7' },
      environment: 'homo',
      knownRegisters: 3,
    };
    const transfer = await sendSnapshot(link, snap, { fromName: 'Caja 1', pairing });

    expect(link.sent.map(typeOf)).toEqual(['snapshot-begin', 'snapshot-registers', 'snapshot-rows', 'snapshot-rows', 'snapshot-rows', 'snapshot-end']);
    // A random transfer id in begin, echoed by every later message of the transfer (ruling C4).
    expect(transfer).toMatch(UUID);
    expect(link.sent.map(transferOf)).toEqual(link.sent.map(() => transfer));
    expect(link.sent[0]).toEqual({ type: 'snapshot-begin', transfer, from: A, fromName: 'Caja 1', vector: snap.vector, cursor: snap.cursor, rows: 1_200, pairing });
    expect(link.sent[1]).toEqual({ type: 'snapshot-registers', transfer, events: snap.registerEvents });
    const chunks = link.sent.filter((m) => typeOf(m) === 'snapshot-rows').map((m) => (m as { rows: RemoteEvent[] }).rows);
    expect(chunks.map((c) => c.length)).toEqual([500, 500, 200]);
    expect(chunks.flat()).toEqual(snap.rows);
    expect(link.sent.at(-1)).toEqual({ type: 'snapshot-end', transfer });
    // Every message is a live message as the receiving side parses it, unchanged.
    for (const m of link.sent) expect(parseLiveMessage(m)).toEqual(m);
    expect(SNAPSHOT_CHUNK).toBe(500);

    // Nothing to send: begin and end only, no empty chunk. Each transfer has its own id; a caller may give it.
    const empty = new RecordingLink();
    const other = await sendSnapshot(empty, snapshotOf([], []), { fromName: 'Caja 1', pairing: null });
    expect(empty.sent.map(typeOf)).toEqual(['snapshot-begin', 'snapshot-end']);
    expect(other).not.toBe(transfer);
    const given = new RecordingLink();
    expect(await sendSnapshot(given, snapshotOf([], []), { fromName: 'Caja 1', pairing: null, transfer: T2 })).toBe(T2);
    expect(given.sent.map(transferOf)).toEqual([T2, T2]);
  });

  it('chunks are halved by their UTF-8 bytes until each message fits in 512 KiB; 500 large invoices go 63 at a time', async () => {
    expect(MAX_SNAPSHOT_MESSAGE_BYTES).toBe(LIMIT);
    expect(LIMIT).toBeLessThan(MAX_MESSAGE_BYTES);
    const send = async (rows: RemoteEvent[]) => {
      const link = new RecordingLink();
      await sendSnapshot(link, snapshotOf(rows, []), { fromName: 'Caja 1', pairing: null });
      for (const m of link.sent) expect(bytesOf(m)).toBeLessThanOrEqual(LIMIT);
      const chunks = link.sent.filter((m) => typeOf(m) === 'snapshot-rows').map((m) => (m as { rows: RemoteEvent[] }).rows);
      expect(chunks.flat()).toEqual(rows);
      return chunks.map((c) => c.length);
    };
    // Measured: 500 invoices at their largest in practice (about 4.3 KB each with their proof, 2.1 MB) halve three times;
    // 500 products with their column clocks (about 1.3 KB each, 640 KB) once.
    expect(await send(Array.from({ length: 500 }, (_, i) => largeInvoiceRow(i + 1)))).toEqual([63, 63, 63, 63, 63, 63, 63, 59]);
    expect(await send(Array.from({ length: 500 }, (_, i) => productRow(i + 1)))).toEqual([250, 250]);

    // Rows of 9,000 "ñ" (19 KB in UTF-8, 10,000 UTF-16 units): 50 of them pass 512 KiB in bytes though not in
    // characters. Halved to 25, and the smaller size holds for the rest of the transfer.
    expect(await send(Array.from({ length: 100 }, (_, i) => productRow(i + 1, { description: 'ñ'.repeat(9_000) })))).toEqual([25, 25, 25, 25]);

    // One row that cannot fit at all: refused before it is sent.
    const tooBig = new RecordingLink();
    await expect(sendSnapshot(tooBig, snapshotOf([productRow(1, { description: 'x'.repeat(LIMIT) })]), { fromName: 'Caja 1', pairing: null })).rejects.toThrow(
      RangeError,
    );
    expect(tooBig.sent.map(typeOf)).toEqual(['snapshot-begin', 'snapshot-registers']);
  });

  it('the receiver drops what comes before begin, rejects anything of its transfer after end, and 60 s of silence', async () => {
    vi.useFakeTimers();
    try {
      // Before begin no transfer is current: a chunk then belongs to another (an old one) and is dropped.
      const early = recordingSink();
      const r1 = new SnapshotReceiver(early.sink);
      await r1.handle(rowsOf([productRow(1)]));
      await r1.handle(end());
      expect(await outcome(r1.done)).toBe('pending');
      expect(early.calls).toEqual([]);
      await r1.handle(begin(0));
      await r1.handle(end());
      expect(await outcome(r1.done)).toBe('resolved');
      expect(early.calls).toEqual(['begin:0', 'end']);

      // Anything of the transfer after end (and before end was handled): nothing of the transfer reaches the sink.
      for (const late of [rowsOf([]), end(), begin(), { type: 'snapshot-done', transfer: T1 }] as SnapshotMessage[]) {
        const after = recordingSink();
        const r2 = new SnapshotReceiver(after.sink);
        void r2.handle(begin());
        void r2.handle(end());
        await r2.handle(late);
        expect(await outcome(r2.done)).toMatchObject({ name: 'SnapshotError', code: 'order' });
        expect(after.calls).toEqual([]);
      }
      // A second begin of the same transfer, or `snapshot-done` (the receiver's own answer), is out of order too.
      const twice = new SnapshotReceiver(recordingSink().sink);
      await twice.handle(begin());
      await twice.handle(begin());
      expect(await outcome(twice.done)).toMatchObject({ code: 'order' });
      const done = new SnapshotReceiver(recordingSink().sink);
      await done.handle(begin());
      await done.handle({ type: 'snapshot-done', transfer: T1 });
      expect(await outcome(done.done)).toMatchObject({ code: 'order' });

      // 60 s without a message, counted from the last one (or from the start).
      const quiet = recordingSink();
      const r3 = new SnapshotReceiver(quiet.sink);
      await vi.advanceTimersByTimeAsync(SNAPSHOT_IDLE_MS - 1_000);
      await r3.handle(begin(1));
      await vi.advanceTimersByTimeAsync(SNAPSHOT_IDLE_MS - 1_000);
      await r3.handle(rowsOf([productRow(1)]));
      await vi.advanceTimersByTimeAsync(SNAPSHOT_IDLE_MS - 1_000);
      expect(await outcome(r3.done)).toBe('pending');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await outcome(r3.done)).toMatchObject({ name: 'SnapshotError', code: 'idle' });
      expect(quiet.calls).toEqual(['begin:1', 'rows:1']);
      const never = new SnapshotReceiver(recordingSink().sink);
      await vi.advanceTimersByTimeAsync(SNAPSHOT_IDLE_MS);
      expect(await outcome(never.done)).toMatchObject({ code: 'idle' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('the receiver drops the messages of another transfer: a late chunk of an old transfer never breaks the new one', async () => {
    const rec = recordingSink();
    const r = new SnapshotReceiver(rec.sink);
    // Transfer T1 was cut midway on the sender's side; its late chunks arrive around the new transfer T2.
    await r.handle(rowsOf([productRow(1)], T1));
    await r.handle(begin(2, T2));
    await r.handle(rowsOf([productRow(1), productRow(2)], T1));
    await r.handle(begin(5, T1));
    await r.handle(end(T1));
    await r.handle(registersOf([registerEvent(A, 1)], T2));
    await r.handle(rowsOf([productRow(1), productRow(2)], T2));
    await r.handle({ type: 'snapshot-done', transfer: T1 });
    // T2's row count is checked against T2's begin only: T1's rows never counted.
    await r.handle(end(T2));
    expect(await outcome(r.done)).toBe('resolved');
    expect(rec.calls).toEqual(['begin:2', 'registers:1', 'rows:2', 'end']);
  });

  it('the receiver hands each message to the sink in order, one at a time, and resolves done once end is handled', async () => {
    let release!: () => void;
    let gate = new Promise<void>((r) => (release = r));
    const rec = recordingSink(() => gate);
    const r = new SnapshotReceiver(rec.sink);
    // Messages arrive faster than the sink takes them.
    void r.handle(begin(3));
    void r.handle(registersOf([registerEvent(A, 1)]));
    void r.handle(rowsOf([productRow(1), productRow(2)]));
    void r.handle(rowsOf([productRow(3)]));
    void r.handle(end());
    // The link closing once end arrived changes nothing: the transfer is whole.
    r.fail('closed');
    expect(await outcome(r.done)).toBe('pending');
    expect(rec.calls).toEqual(['begin:3']);
    gate = Promise.resolve();
    release();
    // Each message's proofs are checked first, on real time.
    await r.done;
    expect(rec.calls).toEqual(['begin:3', 'registers:1', 'rows:2', 'rows:1', 'end']);
    expect(rec.overlapped()).toBe(false);
  });

  it('fail(), a failing sink or a row count that does not match begin rejects done; nothing after it reaches the sink', async () => {
    const cut = recordingSink();
    const r1 = new SnapshotReceiver(cut.sink);
    await r1.handle(begin(2));
    r1.fail('closed');
    await r1.handle(rowsOf([productRow(1), productRow(2)]));
    await r1.handle(end());
    const e1 = await outcome(r1.done);
    expect(e1).toBeInstanceOf(SnapshotError);
    expect(e1).toMatchObject({ code: 'closed' });
    expect(cut.calls).toEqual(['begin:2']);

    const boom = new Error('apply failed');
    const failing = recordingSink();
    const r2 = new SnapshotReceiver({ ...failing.sink, rows: () => Promise.reject(boom) });
    await r2.handle(begin(2));
    await r2.handle(rowsOf([productRow(1), productRow(2)]));
    await r2.handle(end());
    expect(await outcome(r2.done)).toBe(boom);
    expect(failing.calls).toEqual(['begin:2']);

    // begin promised 3 rows, 2 came: the transfer is not finished (its coverage must not be raised).
    const short = recordingSink();
    const r3 = new SnapshotReceiver(short.sink);
    await r3.handle(begin(3));
    await r3.handle(rowsOf([productRow(1), productRow(2)]));
    await r3.handle(end());
    expect(await outcome(r3.done)).toMatchObject({ code: 'incomplete' });
    expect(short.calls).toEqual(['begin:3', 'rows:2']);
  });

  it('signSnapshot signs the sender\'s own events as any register can check, and leaves the others\' proofs alone', async () => {
    const plain = (r: RemoteEvent): RemoteEvent => {
      const { sig: _, ...event } = r.event;
      return { ...r, event };
    };
    const snap = snapshotOf([plain(productRow(1)), largeInvoiceRow(2)], [A, B]);
    const own = { ...snap, registerEvents: [plain(snap.registerEvents[0]), snap.registerEvents[1]] };
    const out = await signSnapshot(await testIdentity(A), own);
    // The same bytes node:crypto signs.
    expect(out).toEqual(snapshotOf([productRow(1), largeInvoiceRow(2)], [A, B]));
    for (const r of [...out.registerEvents, ...out.rows]) expect(await verifyEvents(r.registerId, [r.event])).toBe(true);
  });

  it('an event its register did not sign fails the transfer, whoever sends it: nothing of its message, nor after it, reaches the sink', async () => {
    const changed = productRow(2);
    const byAnother: RemoteEvent = { registerId: A, event: (await signEvents(await testIdentity(B), [productRow(2).event]))[0] };
    const forgeries: RemoteEvent[] = [
      { ...changed, event: { ...changed.event, payload: { ...changed.event.payload, price: 1 } } },
      { ...changed, registerId: B },
      byAnother,
    ];
    for (const bad of forgeries) {
      const rec = recordingSink();
      const r = new SnapshotReceiver(rec.sink);
      await r.handle(begin(4));
      await r.handle(rowsOf([productRow(1)]));
      await r.handle(rowsOf([bad, productRow(3)]));
      await r.handle(rowsOf([productRow(4)]));
      await r.handle(end());
      expect(await outcome(r.done)).toMatchObject({ code: 'forged' });
      expect(rec.calls).toEqual(['begin:4', 'rows:1']);
    }
    const rec = recordingSink();
    const r = new SnapshotReceiver(rec.sink);
    await r.handle(begin(0));
    await r.handle(registersOf([registerEvent(A, 1), { ...registerEvent(A, 2), registerId: B }]));
    expect(await outcome(r.done)).toMatchObject({ code: 'forged' });
    expect(rec.calls).toEqual(['begin:0']);
  });

  it('parseLiveMessage accepts the snapshot messages and resync-request, and refuses malformed ones', () => {
    const rows = [productRow(1), largeInvoiceRow(2)];
    const with0 = (change: object) => ({ ...rows[0], event: { ...rows[0].event, ...change } });
    const events = [registerEvent(A, 4), registerEvent(B, 2)];
    const ok: unknown[] = [
      begin(2),
      { ...begin(0), cursor: 'r:1765000000.0.abc', vector: {} },
      { ...begin(0), pairing: { empresa: { cuit: '20111111112', razonSocial: 'X', condicionIva: 'MONO', domicilio: 'Y', inicioActividades: '2020-03-01', iibb: '' }, environment: 'prod', knownRegisters: 1 } },
      registersOf(events),
      rowsOf(rows),
      end(),
      { type: 'snapshot-done', transfer: T1 },
      { type: 'resync-request' },
    ];
    for (const m of ok) expect(parseLiveMessage(m)).toEqual(m);
    // Ids come out in lower case; unknown fields are dropped.
    expect(parseLiveMessage({ ...begin(0), from: A.toUpperCase(), vector: { [B.toUpperCase()]: 3 }, extra: 1 })).toEqual({ ...begin(0), vector: { [B]: 3 } });
    expect(parseLiveMessage({ type: 'snapshot-end', transfer: T1.toUpperCase() })).toEqual(end());
    expect(parseLiveMessage({ type: 'snapshot-done', transfer: T1.toUpperCase(), extra: 1 })).toEqual({ type: 'snapshot-done', transfer: T1 });
    expect(parseLiveMessage({ type: 'resync-request', extra: 1 })).toEqual({ type: 'resync-request' });

    const tooMany = Array.from({ length: SNAPSHOT_CHUNK + 1 }, (_, i) => productRow(i + 1));
    const bad: unknown[] = [
      // Every message names its transfer, a uuid.
      ...ok.filter((m) => typeOf(m) !== 'resync-request').map((m) => ({ ...(m as object), transfer: undefined })),
      ...ok.filter((m) => typeOf(m) !== 'resync-request').map((m) => ({ ...(m as object), transfer: 'nope' })),
      { type: 'snapshot-end' },
      { type: 'snapshot-done' },
      { ...begin(0), from: 'nope' },
      { ...begin(0), fromName: 'x'.repeat(101) },
      { ...begin(0), vector: { nope: 1 } },
      { ...begin(0), vector: { [A]: -1 } },
      { ...begin(0), vector: { [A]: 1, [A.toUpperCase()]: 2 } },
      { ...begin(0), cursor: 5 },
      { ...begin(0), cursor: 'c'.repeat(257) },
      { ...begin(0), rows: -1 },
      { ...begin(0), pairing: { environment: 'demo' } },
      { ...begin(0), pairing: { ...(ok[2] as { pairing: PairingInfo }).pairing, environment: 'demo' } },
      { ...begin(0), pairing: { ...(ok[2] as { pairing: PairingInfo }).pairing, empresa: { cuit: '123' } } },
      { type: 'snapshot-begin' },
      { type: 'snapshot-registers', transfer: T1, events: [{ registerId: 'nope', event: events[0].event }] },
      { type: 'snapshot-registers', transfer: T1, events: [{ registerId: A, event: { ...events[0].event, kind: 'product' } }] },
      { type: 'snapshot-registers', transfer: T1, events: [{ registerId: A, event: null }] },
      { type: 'snapshot-registers', transfer: T1, events: 'x' },
      { type: 'snapshot-rows', transfer: T1, rows: tooMany },
      { type: 'snapshot-rows', transfer: T1, rows: [with0({ kind: 'register' })] },
      { type: 'snapshot-rows', transfer: T1, rows: [with0({ payload: [] })] },
      { type: 'snapshot-rows', transfer: T1, rows: [with0({ hlc: 5 })] },
      { type: 'snapshot-rows', transfer: T1, rows: [with0({ sig: undefined })] },
      { type: 'snapshot-rows', transfer: T1, rows: [with0({ sig: 'x'.repeat(201) })] },
      { type: 'snapshot-rows', transfer: T1, rows: [with0({ seq: 0 })] },
      { type: 'snapshot-rows', transfer: T1, rows: [{ ...rows[0], registerId: 'nope' }] },
      { type: 'snapshot-rows', transfer: T1, rows: [null] },
      { type: 'snapshot-rows', transfer: T1 },
    ];
    for (const m of bad) expect(parseLiveMessage(m), JSON.stringify(m).slice(0, 120)).toBeNull();
  });
});
