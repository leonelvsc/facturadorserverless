import type { SyncEvent } from '../sync-types';
import { InOrderBuffer, LIVE_BATCH, MAX_EARLY_PER_ORIGIN, PUSH_DEBOUNCE_MS, UPSTREAM_LAG_MS, UpstreamTable } from './ebt';
import type { OriginHave } from './live-messages';
import { liveEvent } from './memory-live-log.spec-util';

/** This register (C) and the others. A is the origin whose events the upstream tests follow. */
const A = '6f1c1b8e-0000-4000-8000-00000000000a';
const B = '6f1c1b8e-0000-4000-8000-00000000000b';
const C = '6f1c1b8e-0000-4000-8000-00000000000c';
const D = '6f1c1b8e-0000-4000-8000-00000000000d';
const E = '6f1c1b8e-0000-4000-8000-00000000000e';

/** A `have` as a peer sends it: per origin [seq (coverage), held]; want does not matter to the table. */
function have(entries: Record<string, [number, number]>): OriginHave {
  return Object.fromEntries(Object.entries(entries).map(([id, [seq, held]]) => [id, { seq, held, want: false }]));
}

const open = (...peers: [string, OriginHave][]) => new Map(peers);
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const events = (seqs: number[], origin = A): SyncEvent[] => seqs.map((seq) => liveEvent(origin, seq));
const seqsOf = (r: { ready: SyncEvent[] }) => r.ready.map((e) => e.seq);

describe('ebt', () => {
  it('fixes the exchange constants', () => {
    expect([UPSTREAM_LAG_MS, MAX_EARLY_PER_ORIGIN, LIVE_BATCH, PUSH_DEBOUNCE_MS]).toEqual([3_000, 5_000, 500, 300]);
  });

  it('the upstream for X is X when connected, else the connected peer with the highest held for X, ties to the lowest id', () => {
    const t = 0;
    const table = new UpstreamTable(C, () => t);
    // A is not connected: of B (5) and D (7), D holds more of A.
    expect(table.update(open([B, have({ [A]: [5, 5] })], [D, have({ [A]: [7, 7] })]))).toEqual(new Map([[A, { from: null, to: D }]]));
    expect(table.upstream(A)).toBe(D);
    expect(table.origins()).toEqual([A]);

    // A tie goes to the lowest id, whatever the order of the map.
    const tie = new UpstreamTable(C, () => t);
    tie.update(open([D, have({ [A]: [7, 7] })], [B, have({ [A]: [7, 7] })]));
    expect(tie.upstream(A)).toBe(B);

    // A connects: it is the upstream at once, even before its own have arrives. Nothing else changed.
    expect(table.update(open([A, {}], [B, have({ [A]: [5, 5] })], [D, have({ [A]: [7, 7] })]))).toEqual(new Map([[A, { from: D, to: A }]]));
    expect(table.update(open([A, have({ [A]: [9, 9] })], [B, have({ [A]: [5, 5] })], [D, have({ [A]: [7, 7] })]))).toEqual(new Map());

    // This register's own origin is never one, though peers name it; ids are taken in any case.
    table.update(open([A, have({ [A]: [9, 9], [C.toUpperCase()]: [3, 3] })], [B.toUpperCase(), have({ [E]: [2, 2] })]));
    expect(table.upstream(C)).toBeNull();
    expect(table.upstream(E.toUpperCase())).toBe(B);
    expect(table.origins().sort()).toEqual([A, E]);
    expect(table.upstream('6f1c1b8e-0000-4000-8000-0000000000ff')).toBeNull();
  });

  it('the upstream is chosen by held, not coverage: a peer with seq 900 and held 0 loses to one with seq 800 and held 800', () => {
    const table = new UpstreamTable(C, () => 0);
    // B sorts first and covers more (a snapshot raised it), but holds no event to relay.
    table.update(open([B, have({ [A]: [900, 0] })], [D, have({ [A]: [800, 800] })]));
    expect(table.upstream(A)).toBe(D);
  });

  it('moves to a peer ahead of the upstream only after more than 3 s behind (none at 2.9 s, moved at 3.1 s)', () => {
    let t = 0;
    const table = new UpstreamTable(C, () => t);
    const at = (b: number, d: number, e: number) => open([B, have({ [A]: [b, b] })], [D, have({ [A]: [d, d] })], [E, have({ [A]: [e, e] })]);
    table.update(at(10, 10, 10));
    expect(table.upstream(A)).toBe(B);

    // D and E get ahead of B at t = 0.
    expect(table.update(at(10, 12, 15))).toEqual(new Map());
    t = 2_900;
    expect(table.update(at(10, 12, 15))).toEqual(new Map());
    t = 3_100;
    // To the one furthest ahead.
    expect(table.update(at(10, 12, 15))).toEqual(new Map([[A, { from: B, to: E }]]));

    // Behind for more than 3 s means continuously: catching up in between starts the wait again.
    t = 10_000;
    expect(table.update(at(20, 21, 15))).toEqual(new Map());
    t = 12_000;
    expect(table.update(at(20, 21, 21))).toEqual(new Map());
    t = 14_000;
    expect(table.update(at(20, 22, 21))).toEqual(new Map());
    // 3 s after 10 s would have moved; it is only 1 s since D got ahead again.
    t = 15_000;
    expect(table.update(at(20, 22, 21))).toEqual(new Map());
    t = 16_900;
    expect(table.update(at(20, 22, 21))).toEqual(new Map());
    t = 17_100;
    expect(table.update(at(20, 22, 21))).toEqual(new Map([[A, { from: E, to: D }]]));
  });

  it("measures a peer ahead against what this register holds too: a have fresher than the upstream's last one moves nothing", () => {
    let t = 0;
    const table = new UpstreamTable(C, () => t);
    const at = (b: number, d: number) => open([B, have({ [A]: [b, b] })], [D, have({ [A]: [d, d] })]);
    table.update(at(10, 10), { [A]: 10 });
    expect(table.upstream(A)).toBe(B);
    // D's have is newer than B's last one, but B already pushed this register past it (14): D is not ahead.
    expect(table.update(at(10, 12), { [A]: 14 })).toEqual(new Map());
    t = 4_000;
    expect(table.update(at(10, 12), { [A]: 14 })).toEqual(new Map());
    // Ahead of both, for more than 3 s: D takes over. This register is never a candidate itself.
    t = 5_000;
    expect(table.update(at(10, 16), { [A]: 14 })).toEqual(new Map());
    t = 8_100;
    expect(table.update(at(10, 16), { [A]: 14 })).toEqual(new Map([[A, { from: B, to: D }]]));
    expect(table.update(at(10, 16), { [A]: 99 })).toEqual(new Map());
    expect(table.upstream(A)).toBe(D);
  });

  it("goes back to X at once when X connects; losing the upstream's link picks a new one at once", () => {
    const t = 0;
    const table = new UpstreamTable(C, () => t);
    const b = have({ [A]: [5, 5] });
    const d = have({ [A]: [7, 7] });
    table.update(open([B, b], [D, d]));
    expect(table.upstream(A)).toBe(D);

    expect(table.update(open([A, have({ [A]: [9, 9] })], [B, b], [D, d]))).toEqual(new Map([[A, { from: D, to: A }]]));
    // A's link closes: the best of the others at once, no 3 s wait.
    expect(table.update(open([B, b], [D, d]))).toEqual(new Map([[A, { from: A, to: D }]]));
    expect(table.update(open([B, b]))).toEqual(new Map([[A, { from: D, to: B }]]));
    // No link names A any more: no upstream, and nothing to report (no one to tell).
    expect(table.update(open())).toEqual(new Map());
    expect(table.upstream(A)).toBeNull();
    expect(table.origins()).toEqual([]);
  });

  it('wants() is true only toward the chosen upstream and never for its own origin', () => {
    const table = new UpstreamTable(C, () => 0);
    table.update(open([A, have({ [A]: [3, 3], [C]: [4, 4] })], [B, have({ [E]: [2, 2], [C]: [9, 9] })], [D, have({ [E]: [1, 1] })]));
    const all = [A, E, C, B];
    expect(table.wants(A, all)).toEqual({ [A]: true, [E]: false, [C]: false, [B]: false });
    expect(table.wants(B.toUpperCase(), all)).toEqual({ [A]: false, [E]: true, [C]: false, [B]: false });
    expect(table.wants(D, all)).toEqual({ [A]: false, [E]: false, [C]: false, [B]: false });
    expect(table.wants(D, [])).toEqual({});
  });

  it('InOrderBuffer drops seq < next, holds early events and releases them in order when the gap is filled', () => {
    const buffer = new InOrderBuffer();
    buffer.reset(A, 4);
    expect(buffer.expected(A)).toBe(4);
    expect(buffer.offer(A, events([1, 2, 3]))).toEqual({ ready: [], overflow: false });
    expect(buffer.offer(A, events(range(5, 9)))).toEqual({ ready: [], overflow: false });
    expect(buffer.offer(A, events([4]))).toEqual({ ready: events(range(4, 9)), overflow: false });
    expect(buffer.expected(A)).toBe(10);
    // Late copies are dropped, the next one is ready; a batch out of order comes out in order, each seq once.
    expect(seqsOf(buffer.offer(A, events([7, 10])))).toEqual([10]);
    expect(seqsOf(buffer.offer(A, events([13, 12, 13, 11])))).toEqual([11, 12, 13]);

    // An origin never reset starts at 1, and has its own order.
    expect(seqsOf(buffer.offer(B, events([2], B)))).toEqual([]);
    expect(seqsOf(buffer.offer(B, events([1], B)))).toEqual([1, 2]);

    // Resetting forward (the mailbox brought events) drops what is held below and frees what is next.
    expect(seqsOf(buffer.offer(A, events([16, 17, 19])))).toEqual([]);
    buffer.reset(A, 17);
    expect(seqsOf(buffer.offer(A, []))).toEqual([17]);
    expect(seqsOf(buffer.offer(A, events([18])))).toEqual([18, 19]);
    expect(seqsOf(buffer.offer(A, events([16])))).toEqual([]);
  });

  it('more than 5,000 held events of one origin refuse the batch and keep what was held', () => {
    const buffer = new InOrderBuffer();
    buffer.reset(A, 1);
    for (let from = 2; from <= 5_001; from += LIVE_BATCH) {
      expect(buffer.offer(A, events(range(from, Math.min(from + LIVE_BATCH - 1, 5_001))))).toEqual({ ready: [], overflow: false });
    }
    // 5,000 held: the next early batch is refused whole, even its first event.
    expect(buffer.offer(A, events([5_002, 5_003]))).toEqual({ ready: [], overflow: true });
    expect(buffer.expected(A)).toBe(1);
    // Other origins have their own limit.
    expect(seqsOf(buffer.offer(B, events([1], B)))).toEqual([1]);
    // The gap filled: exactly what was held comes out, nothing of the refused batch.
    expect(seqsOf(buffer.offer(A, events([1])))).toEqual(range(1, 5_001));
    expect(buffer.expected(A)).toBe(5_002);

    // A batch that fills the gap is never refused, however much it brings.
    const small = new InOrderBuffer(2);
    small.reset(A, 1);
    expect(small.offer(A, events([3, 4]))).toEqual({ ready: [], overflow: false });
    expect(small.offer(A, events([6]))).toEqual({ ready: [], overflow: true });
    expect(seqsOf(small.offer(A, events([1, 2, 5, 6])))).toEqual(range(1, 6));
  });
});
