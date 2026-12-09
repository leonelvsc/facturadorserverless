import { MemoryMailbox } from './memory-mailbox';
import { OutgoingBundle } from './sync-types';

const b = (registerId: string, fromSeq: number, toSeq: number): OutgoingBundle => ({ registerId, fromSeq, toSeq, iv: 'aXY=', ct: 'Y3Q=' });

describe('MemoryMailbox', () => {
  it('push is idempotent by id', async () => {
    const m = new MemoryMailbox();
    await m.push(b('r1', 1, 2));
    await m.push(b('r1', 1, 2));
    const r = await m.pull(null);
    expect(r.bundles.length).toBe(1);
    expect(r.bundles[0].id).toBe('r1-1-2');
    expect(Number.isNaN(Date.parse(r.bundles[0].at))).toBe(false);
  });

  it('an empty mailbox has a null cursor and no more', async () => {
    expect(await new MemoryMailbox().pull(null)).toEqual({ bundles: [], cursor: null, more: false });
  });

  it('pages in push order and more is true only when more remain', async () => {
    const m = new MemoryMailbox();
    for (let i = 1; i <= 5; i++) await m.push(b('r1', i, i));
    const p1 = await m.pull(null, 2);
    expect(p1.bundles.map((x) => x.id)).toEqual(['r1-1-1', 'r1-2-2']);
    expect(p1.more).toBe(true);
    const p2 = await m.pull(p1.cursor, 2);
    expect(p2.bundles.map((x) => x.id)).toEqual(['r1-3-3', 'r1-4-4']);
    expect(p2.more).toBe(true);
    const p3 = await m.pull(p2.cursor, 2);
    expect(p3.bundles.map((x) => x.id)).toEqual(['r1-5-5']);
    expect(p3.more).toBe(false);
    const p4 = await m.pull(p3.cursor, 2);
    expect(p4.bundles).toEqual([]);
    expect(p4.more).toBe(false);
    expect(p4.cursor).toBe(p3.cursor);
  });

  it('seed adds incoming bundles as they are', async () => {
    const m = new MemoryMailbox();
    m.seed([{ ...b('r2', 1, 1), id: 'r2-1-1', at: '2026-12-06T10:00:00.000Z' }]);
    await m.push(b('r1', 1, 1));
    const r = await m.pull(null);
    expect(r.bundles.map((x) => x.id)).toEqual(['r2-1-1', 'r1-1-1']);
    expect(r.bundles[0].at).toBe('2026-12-06T10:00:00.000Z');
  });

  it('validates limit like the function: an integer from 1 to 100, 50 by default', async () => {
    const m = new MemoryMailbox();
    for (let i = 1; i <= 60; i++) await m.push(b('r1', i, i));
    expect((await m.pull(null)).bundles.length).toBe(50);
    expect((await m.pull(null, 100)).bundles.length).toBe(60);
    expect((await m.pull(null, 1)).bundles.length).toBe(1);
    for (const bad of [0, 101, -1, 2.5, Number.NaN]) {
      await expect(m.pull(null, bad)).rejects.toThrow(RangeError);
    }
  });

  it('when nothing is new the cursor is the one passed, even for an empty mailbox; null only without one', async () => {
    const empty = new MemoryMailbox();
    expect(await empty.pull('7')).toEqual({ bundles: [], cursor: '7', more: false });
    expect(await empty.pull(null)).toEqual({ bundles: [], cursor: null, more: false });
    const m = new MemoryMailbox();
    await m.push(b('r1', 1, 1));
    expect(await m.pull('9')).toEqual({ bundles: [], cursor: '9', more: false });
  });

  it('overlap re-reads the bundles of the 5 s before the cursor', async () => {
    const t0 = Date.UTC(2026, 11, 7, 10, 0, 0);
    const m = new MemoryMailbox();
    // Seconds after t0: 0, 9.999, 10, 12, 15, then one more after the cursor.
    const offsets = [0, 9_999, 10_000, 12_000, 15_000, 30_000];
    m.seed(offsets.map((ms, i) => ({ ...b('r1', i + 1, i + 1), id: `r1-${i + 1}-${i + 1}`, at: new Date(t0 + ms).toISOString() })));
    const first = await m.pull(null, 5);
    expect(first.cursor).toBe('5');

    // The bundle before the cursor is r1-5-5 (t0 + 15 s): overlap starts at the first bundle at t0 + 10 s or later.
    const again = await m.pull('5', 50, { overlap: true });
    expect(again.bundles.map((x) => x.id)).toEqual(['r1-3-3', 'r1-4-4', 'r1-5-5', 'r1-6-6']);
    expect(again.cursor).toBe('6');
    expect(again.more).toBe(false);
    // The limit counts the re-read bundles, and the cursor is the last one returned, as on the function.
    const limited = await m.pull('5', 2, { overlap: true });
    expect(limited.bundles.map((x) => x.id)).toEqual(['r1-3-3', 'r1-4-4']);
    expect(limited).toMatchObject({ cursor: '4', more: true });
    // Without overlap, only what is after the cursor; without a cursor, overlap changes nothing.
    expect((await m.pull('5')).bundles.map((x) => x.id)).toEqual(['r1-6-6']);
    expect((await m.pull('5', 50, { overlap: false })).bundles.map((x) => x.id)).toEqual(['r1-6-6']);
    expect(await m.pull(null, 50, { overlap: true })).toEqual(await m.pull(null));
  });
});
