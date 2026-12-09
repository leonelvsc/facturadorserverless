// Scaling benchmark behind the paper (docs/paper). To run: copy into src/app/sync/live/ and run
// npx ng test --watch=false --include=src/app/sync/live/zz-scaling-bench.spec.ts ; it writes bench.json in the project folder.
import { generateGroupKey } from '../sync-crypto';
import { type SyncKeys, deriveSyncKeys } from '../sync-keys';
import type { OutgoingBundle } from '../sync-types';
import { TEST_IDS, loadTestIdentities, testIdentityNow } from '../test-registers.spec-util';
import { FakeLinkNetwork, type SentMessage } from './fake-link.spec-util';
import { advance, advanceUntil, trackAsyncWork } from './live-clock.spec-util';
import type { LiveStatus } from './live-messages';
import { LiveMesh } from './live-mesh';
import { MemoryLiveLog } from './memory-live-log.spec-util';
import { MemorySignalHub } from './memory-signals';

const CUIT = '20111111112';
const id = (i: number) => TEST_IDS[i];
const status: LiveStatus = { name: 'Caja', puntoVenta: 1, caja: null, lastInvoice: null, pending: 0, environment: 'homo', visible: true, version: '2026.12.08' };
const typeOf = (m: unknown) => (typeof m === 'object' && m !== null ? String((m as { type?: unknown }).type) : '?');

let keys: SyncKeys;
let groupKey: CryptoKey;

async function run(n: number, blocked: [number, number][] = []) {
  const hub = new MemorySignalHub();
  const net = new FakeLinkNetwork();
  for (const [x, y] of blocked) net.block(id(x), id(y));
  const polls: { reader: string; at: number }[] = [];
  const regs = Array.from({ length: n }, (_, i) => {
    const log = new MemoryLiveLog(id(i), 1);
    const inner = hub.transport();
    const mesh = new LiveMesh({
      identity: testIdentityNow(id(i)), env: 'homo', cuit: CUIT, groupKey, keys,
      signals: { send: (s) => inner.send(s), poll: (forId, after) => { polls.push({ reader: forId, at: Date.now() }); return inner.poll(forId, after); } },
      linkFactory: net.factory, log, status: async () => status, onChange: () => undefined, onApplied: () => undefined,
    });
    return { id: id(i), log, mesh };
  });
  const t0 = Date.now();
  for (const r of regs) r.mesh.start();
  const want = (i: number) => n - 1 - blocked.filter(([x, y]) => x === i || y === i).length;
  await advanceUntil(() => regs.every((r, i) => r.mesh.peers().filter((p) => p.direct).length === want(i)), 180_000);
  const upMs = Date.now() - t0;
  const holdsAll = () => regs.every((r) => regs.every((o) => r.log.seqs(o.id).length === o.log.seqs(o.id).length));
  await advanceUntil(holdsAll, 30_000);
  await advance(20_000);

  // One change at register 0.
  const mark = net.sent.length;
  const tc = Date.now();
  regs[0].log.append(1);
  regs[0].mesh.localChange();
  await advanceUntil(holdsAll, 30_000);
  const deliverMs = Date.now() - tc;
  await advance(10_000);
  const seq = regs[0].log.seqs(regs[0].id).at(-1)!;
  const carrying = net.sent.slice(mark).filter((m) => typeOf(m.message) === 'bundle').filter((m) => {
    const b = (m.message as { bundle: OutgoingBundle }).bundle;
    return b.registerId === regs[0].id && b.fromSeq <= seq && seq <= b.toSeq;
  });
  const deliveries = regs.slice(1).map((r) => r.log.delivered(regs[0].id, seq));

  // Steady state: one minute with no change.
  const m2 = net.sent.length;
  const s2 = hub.stored.length;
  const p2 = polls.length;
  const t2 = Date.now();
  await advance(60_000);
  const minute = net.sent.slice(m2) as SentMessage[];
  const byType: Record<string, number> = {};
  let bytes = 0;
  for (const m of minute) {
    byType[typeOf(m.message)] = (byType[typeOf(m.message)] ?? 0) + 1;
    bytes += JSON.stringify(m.message).length;
  }
  // Firestore-style reads: each poll reads every signal of the box stored since that reader's previous poll (min 1).
  const storedAt = hub.stored.map((s) => Date.parse(s.at));
  const last = new Map<string, number>();
  for (const p of polls.slice(0, p2)) last.set(p.reader, p.at);
  let reads = 0;
  for (const p of polls.slice(p2)) {
    const prev = last.get(p.reader) ?? t2;
    reads += Math.max(1, storedAt.filter((t) => t > prev && t <= p.at).length);
    last.set(p.reader, p.at);
  }
  for (const r of regs) r.mesh.stop();
  return {
    n, blocked: blocked.length, upMs, deliverMs,
    links: net.links().filter((l) => l.state === 'open').length / 2,
    bundlesForOneChange: carrying.length,
    relayed: carrying.filter((m) => m.from !== regs[0].id).length,
    deliveries: [Math.min(...deliveries), Math.max(...deliveries)],
    duplicates: regs.reduce((a, r) => a + r.log.duplicates().length, 0),
    controlPerMin: minute.length, controlBytesPerMin: bytes, byType,
    signalsStoredPerMin: hub.stored.length - s2, pollsPerMin: polls.length - p2, readsPerMin: reads,
  };
}

describe('scaling bench (temporary)', () => {
  beforeAll(async () => {
    await loadTestIdentities();
    groupKey = await generateGroupKey();
    keys = await deriveSyncKeys(groupKey);
  });
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 11, 8, 12, 0, 0));
    trackAsyncWork();
  });
  afterEach(() => vi.useRealTimers());

  it('measures', async () => {
    const out = [];
    for (const n of [2, 3, 4, 5, 6, 8, 10]) out.push(await run(n));
    out.push(await run(4, [[0, 2]]));
    out.push(await run(6, [[0, 2], [0, 3]]));
    const mod = 'node:fs';
    const fs = (await import(/* @vite-ignore */ mod)) as { writeFileSync(p: string, d: string): void };
    fs.writeFileSync('bench.json', JSON.stringify(out));
    expect(out.length).toBe(9);
  }, 600_000);
});
