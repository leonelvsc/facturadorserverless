import { type LiveStatus, parseLiveMessage } from './live-messages';

const A = '6f1c1b8e-0000-4000-8000-00000000000a';
const B = '6f1c1b8e-0000-4000-8000-00000000000b';

const status: LiveStatus = {
  name: 'Caja 1',
  puntoVenta: 3,
  caja: { comprobantes: 12, total: 4_177_686, efectivoEnCaja: 1_250_000 },
  lastInvoice: { ptoVta: 3, nro: 1042, at: '2026-12-07T12:00:00.000Z' },
  pending: 2,
  environment: 'homo',
  visible: true,
  version: '2026.12.07',
};
const quiet: LiveStatus = { ...status, puntoVenta: null, caja: null, lastInvoice: null, pending: 0, visible: false };
const origins = { [A]: { seq: 5, held: 5, want: false }, [B]: { seq: 9, held: 0, want: true } };
const have = (o: unknown, s: unknown = status) => ({ type: 'have', origins: o, status: s });

describe('live-messages', () => {
  it('parseLiveMessage accepts each shape and refuses unknown types, negative seqs, a held above its seq and non-uuid origins', () => {
    // Each shape, as is.
    expect(parseLiveMessage(have(origins))).toEqual({ type: 'have', origins, status });
    expect(parseLiveMessage(have(origins, quiet))).toEqual({ type: 'have', origins, status: quiet });
    expect(parseLiveMessage(have(origins, null))).toEqual({ type: 'have', origins, status: null });
    expect(parseLiveMessage(have({}, null))).toEqual({ type: 'have', origins: {}, status: null });
    expect(parseLiveMessage({ type: 'ping', t: 1_796_500_000_000 })).toEqual({ type: 'ping', t: 1_796_500_000_000 });
    expect(parseLiveMessage({ type: 'pong', t: 0 })).toEqual({ type: 'pong', t: 0 });
    // A held equal to its seq is the ordinary case; both may be 0.
    expect(parseLiveMessage(have({ [A]: { seq: 0, held: 0, want: false } }, null))).not.toBeNull();
    // Origins come out in lower case, as the logs key them; unknown fields are dropped.
    expect(parseLiveMessage(have({ [A.toUpperCase()]: { seq: 1, held: 1, want: false, extra: 1 } }, { ...status, extra: 'x' }))).toEqual({
      type: 'have',
      origins: { [A]: { seq: 1, held: 1, want: false } },
      status,
    });
    expect(parseLiveMessage({ type: 'ping', t: 5, extra: true })).toEqual({ type: 'ping', t: 5 });

    // Unknown types and things that are not messages.
    for (const v of [null, undefined, 'have', 7, [], [have(origins)], {}, { type: 'bye' }, { type: 'bundle' }, { type: 'HAVE', origins, status }]) {
      expect(parseLiveMessage(v)).toBeNull();
    }
    // Negative, fractional, unsafe or missing seqs and helds; a held above its seq; a want that is not a boolean.
    for (const entry of [
      { seq: -1, held: 0, want: false },
      { seq: 1, held: -1, want: false },
      { seq: 1.5, held: 1, want: false },
      { seq: 2 ** 53, held: 0, want: false },
      { seq: '5', held: 5, want: false },
      { held: 0, want: false },
      { seq: 5, want: false },
      { seq: 5, held: 6, want: false },
      { seq: 5, held: 5, want: 'yes' },
      { seq: 5, held: 5 },
      null,
      5,
    ]) {
      expect(parseLiveMessage(have({ [A]: entry }, null))).toBeNull();
    }
    // Origins that are not uuids, the same origin twice (case aside), origins that are not a record.
    const one = { seq: 1, held: 1, want: false };
    for (const o of [{ 'not-a-uuid': one }, { __proto__: null, ['']: one }, { [A]: one, [A.toUpperCase()]: one }, [one], null, 'x']) {
      expect(parseLiveMessage(have(o, null))).toBeNull();
    }
    expect(parseLiveMessage(JSON.parse(`{"type":"have","origins":{"__proto__":{"seq":1,"held":1,"want":false}},"status":null}`))).toBeNull();
    // A have without its status field, or with a malformed status.
    expect(parseLiveMessage({ type: 'have', origins })).toBeNull();
    for (const s of [
      'Caja 1',
      { ...status, name: 5 },
      { ...status, name: 'x'.repeat(101) },
      { ...status, puntoVenta: 0 },
      { ...status, puntoVenta: 100_000 },
      { ...status, puntoVenta: '3' },
      { ...status, caja: { comprobantes: -1, total: 0, efectivoEnCaja: 0 } },
      { ...status, caja: { comprobantes: 1, total: 1.5, efectivoEnCaja: 0 } },
      { ...status, caja: { comprobantes: 1, total: 100 } },
      { ...status, lastInvoice: { ptoVta: 3, nro: 0, at: status.lastInvoice?.at } },
      { ...status, lastInvoice: { ptoVta: 3, nro: 1, at: 'ayer' } },
      { ...status, lastInvoice: { ptoVta: 3, nro: 1 } },
      { ...status, pending: -1 },
      { ...status, environment: 'test' },
      { ...status, visible: 'yes' },
      { ...status, version: 7 },
      { ...status, version: 'v'.repeat(41) },
      { name: 'Caja 1' },
    ]) {
      expect(parseLiveMessage(have(origins, s))).toBeNull();
    }
    // Negative caja totals are money like any other (a credit note); the cash in the drawer too.
    expect(parseLiveMessage(have(origins, { ...status, caja: { comprobantes: 1, total: -500, efectivoEnCaja: -100 } }))).not.toBeNull();
    // ping and pong carry a time: a safe integer, 0 or more.
    for (const t of [-1, 1.5, 2 ** 53, '5', null, undefined, Number.NaN]) {
      expect(parseLiveMessage({ type: 'ping', t })).toBeNull();
      expect(parseLiveMessage({ type: 'pong', t })).toBeNull();
    }
  });

  it('parseLiveMessage accepts a bundle of 1 to 500 events of one register and refuses anything else in its place', () => {
    const bundle = { registerId: A, fromSeq: 1, toSeq: 500, iv: 'AAAAAAAAAAAAAAAA', ct: 'q83vEjRWeJA=' };
    expect(parseLiveMessage({ type: 'bundle', bundle })).toEqual({ type: 'bundle', bundle });
    expect(parseLiveMessage({ type: 'bundle', bundle: { ...bundle, fromSeq: 7, toSeq: 7 } })).toEqual({
      type: 'bundle',
      bundle: { ...bundle, fromSeq: 7, toSeq: 7 },
    });
    // The register comes out in lower case, as origins do; unknown fields are dropped.
    expect(parseLiveMessage({ type: 'bundle', bundle: { ...bundle, registerId: A.toUpperCase(), id: 'x' }, extra: 1 })).toEqual({
      type: 'bundle',
      bundle,
    });
    for (const b of [
      null,
      'bundle',
      [bundle],
      { ...bundle, registerId: 'not-a-uuid' },
      { ...bundle, registerId: 5 },
      { ...bundle, fromSeq: 0 },
      { ...bundle, fromSeq: 1.5 },
      { ...bundle, fromSeq: 9, toSeq: 8 },
      { ...bundle, toSeq: 501 },
      { ...bundle, toSeq: 2 ** 53 },
      { ...bundle, iv: 5 },
      { ...bundle, iv: 'no es base64!' },
      { ...bundle, ct: '' },
      { ...bundle, ct: 'abc' },
      { registerId: A, fromSeq: 1, toSeq: 1, iv: bundle.iv },
    ]) {
      expect(parseLiveMessage({ type: 'bundle', bundle: b })).toBeNull();
    }
  });

  it('parseLiveMessage accepts digest and refuses a table that is not 64 lowercase hex characters', () => {
    const hex = (c: string) => c.repeat(64);
    const tables = { product: hex('a'), client: hex('0'), invoice: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' };
    const digest = (o: Record<string, unknown> = {}) => ({ type: 'digest', have: { [A]: 5, [B]: 0 }, tables, ...o });
    expect(parseLiveMessage(digest())).toEqual({ type: 'digest', have: { [A]: 5, [B]: 0 }, tables });
    expect(parseLiveMessage(digest({ have: {} }))).toEqual({ type: 'digest', have: {}, tables });
    // Registers come out in lower case; unknown fields are dropped, in the message and in its tables.
    expect(parseLiveMessage(digest({ have: { [A.toUpperCase()]: 2 }, tables: { ...tables, sale: hex('b') }, extra: 1 }))).toEqual({
      type: 'digest',
      have: { [A]: 2 },
      tables,
    });

    // A table missing, or not 64 lowercase hex characters.
    for (const t of [
      { product: tables.product, client: tables.client },
      { ...tables, product: hex('A') },
      { ...tables, client: hex('g') },
      { ...tables, invoice: hex('a').slice(1) },
      { ...tables, invoice: `${hex('a')}0` },
      { ...tables, invoice: ` ${hex('a').slice(1)}` },
      { ...tables, product: 5 },
      { ...tables, product: null },
      null,
      [tables.product, tables.client, tables.invoice],
      'tables',
    ]) {
      expect(parseLiveMessage(digest({ tables: t }))).toBeNull();
    }
    // A have that is not a vector of registers: not a uuid, a seq that is not a count, the same register twice.
    for (const h of [{ 'not-a-uuid': 1 }, { [A]: -1 }, { [A]: 1.5 }, { [A]: '1' }, { [A]: 1, [A.toUpperCase()]: 1 }, null, [1], undefined]) {
      expect(parseLiveMessage(digest({ have: h }))).toBeNull();
    }
    expect(parseLiveMessage({ type: 'digest', tables })).toBeNull();
    expect(parseLiveMessage({ type: 'digest', have: {} })).toBeNull();
  });

  it('parseLiveMessage accepts pair-reject', () => {
    expect(parseLiveMessage({ type: 'pair-reject' })).toEqual({ type: 'pair-reject' });
    // Unknown fields are dropped, as for every message; the type is exact.
    expect(parseLiveMessage({ type: 'pair-reject', reason: 'x' })).toEqual({ type: 'pair-reject' });
    expect(parseLiveMessage({ type: 'PAIR-REJECT' })).toBeNull();
    expect(parseLiveMessage({ type: 'pair_reject' })).toBeNull();
  });
});
