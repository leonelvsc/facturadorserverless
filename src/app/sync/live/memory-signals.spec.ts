import { ROOM_NOT_FOUND, SyncTransportError } from '../transport-error';
import { MemoryRoomHub, MemorySignalHub } from './memory-signals';

const A = '6f1c1b8e-0000-4000-8000-00000000000a';
const B = '6f1c1b8e-0000-4000-8000-00000000000b';
const C = '6f1c1b8e-0000-4000-8000-00000000000c';
const ROOM = 'WXucDINy7ox16TFeYiJ6IwfovJDh5A3gWFkwZVhcOMs';
const T0 = Date.UTC(2027, 0, 1, 12, 0, 0);
const IV = 'AAAAAAAAAAAAAAAA';
const sealed = (n: number) => ({ iv: IV, ct: btoa(`ct-${n}`) });

async function kindOf(p: Promise<unknown>): Promise<string | null> {
  try {
    await p;
    return null;
  } catch (e) {
    if (e instanceof SyncTransportError) return e.kind;
    throw e;
  }
}

describe('MemorySignalHub', () => {
  it('a hello to null reaches every participant; an offer reaches only its addressee; signals vanish after 2 minutes', async () => {
    let now = T0;
    const hub = new MemorySignalHub(() => now);
    const [a, b, c] = [hub.transport(), hub.transport(), hub.transport()];
    await a.send({ from: A, to: null, kind: 'hello', ...sealed(1) });
    now += 1_000;
    await a.send({ from: A, to: B, kind: 'offer', ...sealed(2) });

    const forB = await b.poll(B, null);
    expect(forB.signals).toEqual([
      { id: expect.any(String), from: A, to: null, kind: 'hello', ...sealed(1), at: new Date(T0).toISOString() },
      { id: expect.any(String), from: A, to: B, kind: 'offer', ...sealed(2), at: new Date(T0 + 1_000).toISOString() },
    ]);
    expect(forB.more).toBe(false);
    expect(new Set(forB.signals.map((s) => s.id)).size).toBe(2);
    const forC = await c.poll(C, null);
    expect(forC.signals.map((s) => s.kind)).toEqual(['hello']);
    // `for` filters by addressee only: the sender reads its own hello too, like on the function.
    expect((await a.poll(A, null)).signals.map((s) => s.kind)).toEqual(['hello']);

    // The cursor is past every signal read, kept or not: nothing comes back after it.
    expect(forC.cursor).toBe(forB.cursor);
    // Every page carries the server's time, like the function's.
    expect(forB.now).toBe(new Date(T0 + 1_000).toISOString());
    expect(await b.poll(B, forB.cursor)).toEqual({ signals: [], cursor: forB.cursor, more: false, now: new Date(T0 + 1_000).toISOString() });
    await b.send({ from: B, to: A, kind: 'answer', ...sealed(3) });
    expect((await c.poll(C, forC.cursor)).signals).toEqual([]);
    expect((await a.poll(A, forC.cursor)).signals.map((s) => [s.from, s.kind])).toEqual([[B, 'answer']]);

    // 2 minutes after it was sent a signal is gone, whatever the cursor; the hub still stores it (TTL is lazy).
    now = T0 + 119_999;
    expect((await c.poll(C, null)).signals.map((s) => s.kind)).toEqual(['hello']);
    now = T0 + 120_000;
    expect((await c.poll(C, null)).signals).toEqual([]);
    expect((await b.poll(B, null)).signals.map((s) => s.kind)).toEqual(['offer']);
    now = T0 + 121_000;
    expect((await b.poll(B, null)).signals).toEqual([]);
    expect(hub.stored.map((s) => s.kind)).toEqual(['hello', 'offer', 'answer']);
  });

  it('pages at most 100 signals at a time, like the function', async () => {
    const hub = new MemorySignalHub(() => T0);
    const t = hub.transport();
    for (let i = 0; i < 150; i++) await t.send({ from: A, to: i % 2 ? B : C, kind: 'ice', ...sealed(i) });
    const first = await t.poll(B, null);
    expect(first.signals.length).toBe(50);
    expect(first.more).toBe(true);
    const second = await t.poll(B, first.cursor);
    expect(second.signals.length).toBe(25);
    expect(second.more).toBe(false);
  });

  it('refuses what the function refuses: a from or to that is not a uuid, an unknown kind, or over 16 KiB', async () => {
    const t = new MemorySignalHub(() => T0).transport();
    expect(await kindOf(t.send({ from: 'caja', to: null, kind: 'hello', ...sealed(1) }))).toBe('http');
    expect(await kindOf(t.send({ from: A, to: 'todos', kind: 'hello', ...sealed(1) }))).toBe('http');
    expect(await kindOf(t.send({ from: A, to: null, kind: 'bye' as 'hello', ...sealed(1) }))).toBe('http');
    expect(await kindOf(t.send({ from: A, to: B, kind: 'offer', iv: IV, ct: btoa('x'.repeat(16 * 1024)) }))).toBe('too_large');
  });
});

describe('MemoryRoomHub', () => {
  it("a room refuses the 21st signal, answers not_found once closed or after 10 minutes, and each side reads only the other's", async () => {
    let now = T0;
    const hub = new MemoryRoomHub(() => now);
    const host = hub.host(ROOM);
    const joiner = hub.joiner(ROOM);

    // Not opened yet.
    expect(hub.isOpen(ROOM)).toBe(false);
    expect(await kindOf(joiner.send('offer', sealed(0)))).toBe('not_found');
    expect(await kindOf(joiner.poll(null))).toBe('not_found');
    expect(await kindOf(host.close())).toBe('not_found');

    expect(await host.open()).toEqual({ expiresAt: new Date(T0 + 600_000).toISOString() });
    expect(hub.isOpen(ROOM)).toBe(true);
    await joiner.send('offer', sealed(1));
    await host.send('answer', sealed(2));
    const atHost = await host.poll(null);
    expect(atHost.signals).toEqual([{ id: expect.any(String), side: 'joiner', kind: 'offer', ...sealed(1), at: new Date(T0).toISOString() }]);
    const atJoiner = await joiner.poll(null);
    expect(atJoiner.signals).toEqual([{ id: expect.any(String), side: 'member', kind: 'answer', ...sealed(2), at: new Date(T0).toISOString() }]);
    expect(await joiner.poll(atJoiner.cursor)).toEqual({ signals: [], cursor: atJoiner.cursor, more: false });

    // Opening it again while open keeps it, signals, count and expiry included.
    expect(await host.open()).toEqual({ expiresAt: new Date(T0 + 600_000).toISOString() });
    expect((await host.poll(null)).signals.length).toBe(1);

    // 20 signals in all, both sides together: the 21st is refused.
    for (let i = 3; i <= 20; i++) await (i % 2 ? joiner : host).send('ice', sealed(i));
    expect(await kindOf(joiner.send('ice', sealed(21)))).toBe('conflict');
    expect(await kindOf(host.send('ice', sealed(21)))).toBe('conflict');
    expect((await host.poll(atHost.cursor)).signals.every((s) => s.side === 'joiner')).toBe(true);
    expect((await joiner.poll(atJoiner.cursor)).signals.every((s) => s.side === 'member')).toBe(true);

    // Closed: not_found for both sides; closing again is fine.
    await host.close();
    expect(hub.isOpen(ROOM)).toBe(false);
    expect(await kindOf(joiner.poll(null))).toBe('not_found');
    expect(await kindOf(joiner.send('ice', sealed(22)))).toBe('not_found');
    expect(await kindOf(host.poll(null))).toBe('not_found');
    expect(await kindOf(host.send('ice', sealed(22)))).toBe('not_found');
    await host.close();

    // Opened again: a new opening, with room for 20 and none of the earlier signals; old cursors still work.
    await host.open();
    expect((await host.poll(null)).signals).toEqual([]);
    await joiner.send('offer', sealed(30));
    expect((await host.poll(atHost.cursor)).signals.map((s) => s.ct)).toEqual([sealed(30).ct]);

    // 10 minutes after that opening it is closed.
    now = T0 + 599_999;
    expect(hub.isOpen(ROOM)).toBe(true);
    now = T0 + 600_000;
    expect(hub.isOpen(ROOM)).toBe(false);
    expect(await kindOf(joiner.poll(null))).toBe('not_found');
    expect(await kindOf(host.send('answer', sealed(31)))).toBe('not_found');
    // Another room id is another room.
    expect(hub.isOpen(ROOM.replace('W', 'V'))).toBe(false);
  });

  it("after 6 openings of the same room id, a joiner's null-cursor poll returns the current opening's signals with more: false", async () => {
    const hub = new MemoryRoomHub(() => T0);
    const host = hub.host(ROOM);
    const joiner = hub.joiner(ROOM);
    // Five full openings (20 signals each, both sides): 100 signals no reader of a later opening may page through.
    for (let opening = 1; opening <= 5; opening++) {
      await host.open();
      for (let i = 0; i < 20; i++) await (i % 2 ? joiner : host).send('ice', sealed(opening * 100 + i));
      await host.close();
    }
    await host.open();
    await host.send('answer', sealed(601));
    await host.send('ice', sealed(602));
    await joiner.send('offer', sealed(603));
    const page = await joiner.poll(null);
    expect(page.signals.map((s) => [s.side, s.ct])).toEqual([
      ['member', sealed(601).ct],
      ['member', sealed(602).ct],
    ]);
    expect(page.more).toBe(false);
    expect((await host.poll(null)).signals.map((s) => s.ct)).toEqual([sealed(603).ct]);
    // A cursor from an earlier opening reads from this opening on, too.
    expect((await joiner.poll('3')).signals.map((s) => s.ct)).toEqual([sealed(601).ct, sealed(602).ct]);
    expect(await joiner.poll(page.cursor)).toEqual({ signals: [], cursor: page.cursor, more: false });
  });

  it('a room that is not open says so with the room wording', async () => {
    const hub = new MemoryRoomHub(() => T0);
    try {
      await hub.joiner(ROOM).poll(null);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(SyncTransportError);
      expect((e as SyncTransportError).message).toBe(ROOM_NOT_FOUND);
    }
  });

  it('refuses a signal over 16 KiB as too_large', async () => {
    const hub = new MemoryRoomHub(() => T0);
    await hub.host(ROOM).open();
    expect(await kindOf(hub.joiner(ROOM).send('offer', { iv: IV, ct: btoa('x'.repeat(16 * 1024)) }))).toBe('too_large');
  });
});
