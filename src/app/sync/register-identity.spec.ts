import {
  type RegisterIdentity,
  canonicalJson,
  generateRegisterIdentity,
  handovers,
  isSignedId,
  prove,
  proves,
  registerIdOf,
  signEvents,
  verifyEvents,
} from './register-identity';
import type { SyncEvent } from './sync-types';
import { TEST_IDS, testIdentity } from './test-registers.spec-util';

const [A, B] = TEST_IDS;

const event = (over: Partial<SyncEvent> = {}): SyncEvent => ({
  seq: 3,
  hlc: `001796731200000.000000.${A}`,
  kind: 'product',
  entityId: '0d2b9c4e-1111-4c1e-9b3a-2f6d8e1c0a52',
  payload: { code: 'TE-1', price: 1234.5, description: 'Té «verde»', alicuotas: [{ id: 5, base: 10 }], barcode: null },
  ...over,
});

describe('canonicalJson', () => {
  it('sorts keys at every level, keeps array order and writes numbers as JavaScript does', () => {
    expect(canonicalJson({ b: [3, { z: 1, a: 2 }], a: 1500.0, é: 'ñ', B: null, '10': true, '9': false })).toBe(
      '{"10":true,"9":false,"B":null,"a":1500,"b":[3,{"a":2,"z":1}],"é":"ñ"}',
    );
  });

  it('is the same after a trip through JSON, whatever the key order', () => {
    const value = { total: 0.1 + 0.2, small: 1e-7, text: 'a"b\\c\n ', nested: { y: [], x: {} } };
    const reordered = { nested: { x: {}, y: [] }, text: value.text, small: value.small, total: value.total };
    expect(canonicalJson(JSON.parse(JSON.stringify(value)))).toBe(canonicalJson(reordered));
  });

  it('leaves out undefined fields, as JSON does, and refuses what JSON cannot say', () => {
    expect(canonicalJson({ a: undefined, b: 1 })).toBe('{"b":1}');
    for (const v of [NaN, Infinity, undefined, () => 1, 1n, [undefined]]) expect(() => canonicalJson(v)).toThrow(TypeError);
  });
});

describe('register identity', () => {
  it('is a new non-extractable key whose id is a version 8 uuid made from the public key', async () => {
    const [x, y] = [await generateRegisterIdentity(), await generateRegisterIdentity()];
    expect(x.id).not.toBe(y.id);
    expect(x.id).toBe(await registerIdOf(x.publicKey));
    expect(x.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(x.privateKey.extractable).toBe(false);
    await expect(crypto.subtle.exportKey('pkcs8', x.privateKey)).rejects.toThrow();
    await expect(crypto.subtle.exportKey('jwk', x.privateKey)).rejects.toThrow();
  });

  it('the fixed test registers are what their keys say, in ascending order', async () => {
    for (const id of TEST_IDS) expect(await registerIdOf((await testIdentity(id)).publicKey)).toBe(id);
    expect([...TEST_IDS].sort()).toEqual(TEST_IDS);
  });

  it('isSignedId tells an id made from a key from the random ones before', () => {
    expect(isSignedId(A)).toBe(true);
    expect(isSignedId(A.toUpperCase())).toBe(true);
    expect(isSignedId(crypto.randomUUID())).toBe(false);
    expect(isSignedId('no')).toBe(false);
  });
});

describe('proofs', () => {
  let a: RegisterIdentity;
  let b: RegisterIdentity;
  beforeAll(async () => {
    [a, b] = [await testIdentity(A), await testIdentity(B)];
  });

  it('a proof verifies for its register, label and value, and for nothing else', async () => {
    const proof = await prove(a, 'label', { x: 1 });
    expect(proof).toHaveLength(128);
    expect(await prove(a, 'label', { x: 1 })).toBe(proof);
    expect(await proves(A, 'label', { x: 1 }, proof)).toBe(true);
    expect(await proves(A.toUpperCase(), 'label', { x: 1 }, proof)).toBe(true);
    expect(await proves(B, 'label', { x: 1 }, proof)).toBe(false);
    expect(await proves(A, 'other', { x: 1 }, proof)).toBe(false);
    expect(await proves(A, 'label', { x: 2 }, proof)).toBe(false);
  });

  it("another register's signature with this register's public key in front is refused", async () => {
    const bytes = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
    const [own, other] = [bytes(await prove(a, 'label', 1)), bytes(await prove(b, 'label', 1))];
    const mixed = new Uint8Array([...own.subarray(0, 32), ...other.subarray(32)]);
    expect(await proves(A, 'label', 1, btoa(String.fromCharCode(...mixed)))).toBe(false);
  });

  it('anything that is not a proof is false, never an error', async () => {
    const proof = await prove(a, 'label', 1);
    for (const bad of [undefined, null, 5, {}, '', 'no es base64 !!', proof.slice(4), `${proof}AAAA`, 'A'.repeat(128)]) {
      expect(await proves(A, 'label', 1, bad), String(bad)).toBe(false);
    }
    expect(await proves(A, 'label', NaN, proof)).toBe(false);
    expect(await proves('6f1c1b8e-0000-4000-8000-00000000000a', 'label', 1, proof)).toBe(false);
  });

  it('signs events so that each field is covered, and leaves the input alone', async () => {
    const plain = event();
    const [signed] = await signEvents(a, [plain]);
    expect(plain.sig).toBeUndefined();
    expect(signed).toEqual({ ...plain, sig: expect.any(String) });
    expect(await verifyEvents(A, [signed])).toBe(true);
    expect(await verifyEvents(B, [signed])).toBe(false);
    const changes: Partial<SyncEvent>[] = [
      { seq: 4 },
      { hlc: `001796731200001.000000.${A}` },
      { kind: 'client' },
      { entityId: '0d2b9c4e-2222-4c1e-9b3a-2f6d8e1c0a52' },
      { payload: { ...plain.payload, price: 1 } },
      { payload: { ...plain.payload, extra: 1 } },
      { sig: undefined },
    ];
    for (const change of changes) expect(await verifyEvents(A, [{ ...signed, ...change }]), JSON.stringify(change)).toBe(false);
  });

  it('one bad event refuses the run; elements that are no events are refused too', async () => {
    const run = await signEvents(a, [event({ seq: 1 }), event({ seq: 2 }), event({ seq: 3 })]);
    expect(await verifyEvents(A, run)).toBe(true);
    expect(await verifyEvents(A, [run[0], { ...run[1], payload: {} }, run[2]])).toBe(false);
    expect(await verifyEvents(A, [null, 5] as unknown as SyncEvent[])).toBe(false);
    expect(await verifyEvents(A, [])).toBe(true);
  });

  it('a payload nested too deep to write is refused, not an error', async () => {
    let deep: unknown = 1;
    for (let i = 0; i < 200_000; i++) deep = [deep];
    const [signed] = await signEvents(a, [event()]);
    expect(await verifyEvents(A, [{ ...signed, payload: { deep } }])).toBe(false);
  });

  it('an announcement replaces another register only with that register’s own proof', async () => {
    const proven = await handovers([b], A);
    expect(proven).toEqual([{ id: B, proof: expect.any(String) }]);
    const announce = async (replaces: unknown) =>
      (await signEvents(a, [event({ kind: 'register', entityId: A, payload: { name: 'Caja 1', puntoVenta: 1, replaces } })]))[0];
    expect(await verifyEvents(A, [await announce(proven)])).toBe(true);
    // Signed by the one who wants to replace it; for another new id; the form from before signatures; not a list.
    const self = await handovers([a], A);
    const elsewhere = await handovers([b], TEST_IDS[2]);
    for (const bad of [[{ id: B, proof: self[0].proof }], elsewhere, [B], [...proven, { id: TEST_IDS[3], proof: 'x' }], 'todas', null]) {
      expect(await verifyEvents(A, [await announce(bad)]), JSON.stringify(bad)).toBe(false);
    }
  });
});
