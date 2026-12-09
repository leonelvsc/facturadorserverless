import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BUNDLES_COLLECTION, TTL_FIELD } from './mailbox';
import { PAIRINGS_COLLECTION, SIGNALS_COLLECTION } from './signals';

// The compiled test runs from functions/lib: the project root, with firebase.json, is two levels up.
const root = join(__dirname, '..', '..');
const readJson = (name: string): unknown => JSON.parse(readFileSync(join(root, name), 'utf8'));

describe('Firestore config of the facturador database', () => {
  it('firebase.json deploys its rules and its indexes file', () => {
    const config = readJson('firebase.json') as { firestore: Array<Record<string, string>> };
    const entry = config.firestore.find((f) => f['database'] === 'facturador');
    assert.deepEqual(entry, { database: 'facturador', rules: 'firestore.rules', indexes: 'firestore.indexes.json' });
  });

  it('TTL policies on expireAt for bundles, signals and pairings; no indexes', () => {
    const indexes = readJson('firestore.indexes.json') as { indexes: unknown[]; fieldOverrides: unknown[] };
    assert.deepEqual(indexes.indexes, []);
    // `signals` covers both `mailboxes/<box>/signals` and `pairings/<id>/signals`; the field stays out of the indexes.
    assert.deepEqual([BUNDLES_COLLECTION, SIGNALS_COLLECTION, PAIRINGS_COLLECTION], ['bundles', 'signals', 'pairings']);
    assert.equal(TTL_FIELD, 'expireAt');
    assert.deepEqual(
      indexes.fieldOverrides,
      [BUNDLES_COLLECTION, SIGNALS_COLLECTION, PAIRINGS_COLLECTION].map((collectionGroup) => ({ collectionGroup, fieldPath: TTL_FIELD, ttl: true, indexes: [] })),
    );
  });
});
