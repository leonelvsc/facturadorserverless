import { asRecord, isCount, isUuid } from '../data/convert';
import type { HaveVector } from './sync-types';

/**
 * A received have vector (register → seq), as a snapshot's coverage and a digest's carry it: every key a uuid, put in
 * lower case and named once, every seq a safe integer ≥ 0. Null when any entry is malformed.
 */
export function parseHaveVector(v: unknown): HaveVector | null {
  const o = asRecord(v);
  if (o === null) return null;
  const out: HaveVector = {};
  for (const [key, seq] of Object.entries(o)) {
    if (!isUuid(key) || !isCount(seq)) return null;
    const id = key.toLowerCase();
    if (Object.hasOwn(out, id)) return null;
    out[id] = seq;
  }
  return out;
}
