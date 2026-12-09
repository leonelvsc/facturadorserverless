/// <reference types="node" />
import { createHash, createPrivateKey, createPublicKey } from 'node:crypto';
import { type RegisterIdentity, identityFromLabel } from './register-identity';

/**
 * Registers for the specs, the same in every run and in ascending id order. Their keys come from a text
 * (identityFromLabel), so none is written down; node:crypto makes them here at once, so a spec can name an id in a constant.
 */
interface TestRegister {
  id: string;
  label: string;
  seed: string;
  publicKey: string;
}

function testRegister(label: string): TestRegister {
  const seed = createHash('sha256').update(label).digest('hex');
  const key = createPrivateKey({ key: Buffer.from(`302e020100300506032b657004220420${seed}`, 'hex'), format: 'der', type: 'pkcs8' });
  const publicKey = createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
  const id = createHash('sha256').update('facturador-register-v1').update(publicKey, 'hex').digest().subarray(0, 16);
  id[6] = (id[6] & 0x0f) | 0x80;
  id[8] = (id[8] & 0x3f) | 0x80;
  return { id: id.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-'), label, seed, publicKey };
}

const FIXED: readonly TestRegister[] = Array.from({ length: 12 }, (_, i) => testRegister(`facturador test register ${i + 1}`)).sort((a, b) =>
  a.id < b.id ? -1 : 1,
);

function registerOf(id: string): TestRegister {
  const found = FIXED.find((r) => r.id === id.toLowerCase());
  if (!found) throw new RangeError(`Not a test register: ${id}`);
  return found;
}

/** The fixed registers' ids, ascending. */
export const TEST_IDS: readonly string[] = FIXED.map((r) => r.id);

/** One of TEST_IDS' seed and public key (hex), for a spec that signs on its own. */
export function testKey(id: string): { seed: string; publicKey: string } {
  return registerOf(id);
}

const imported = new Map<string, Promise<RegisterIdentity>>();

/** The identity of one of TEST_IDS (any case). */
export function testIdentity(id: string): Promise<RegisterIdentity> {
  const { id: key, label } = registerOf(id);
  const known = imported.get(key) ?? identityFromLabel(label);
  imported.set(key, known);
  return known;
}

const loaded = new Map<string, RegisterIdentity>();

/** Imports every fixed key, so testIdentityNow can hand them out at once (before fake timers, say). */
export async function loadTestIdentities(): Promise<void> {
  for (const id of TEST_IDS) loaded.set(id, await testIdentity(id));
}

/** testIdentity without the wait; loadTestIdentities must have run. */
export function testIdentityNow(id: string): RegisterIdentity {
  const identity = loaded.get(id.toLowerCase());
  if (!identity) throw new RangeError(`Not a loaded test register: ${id}`);
  return identity;
}
