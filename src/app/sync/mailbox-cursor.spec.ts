import { RESTORED_CURSOR_PREFIX, RETENTION_FLOOR_MS, cursorToStore, indexCursor, pullStart, retentionFloorCursor } from './mailbox-cursor';

const DAY_MS = 86_400_000;
const NOW = new Date(Date.UTC(2027, 0, 1, 12, 0, 0, 123));
/** A time (ms) and a document id as the function writes a cursor. */
const cursorAt = (ms: number, id = 'AbCdEfGhIjKlMnOpQrSt') => `${Math.floor(ms / 1000)}.${(ms % 1000) * 1_000_000}.${id}`;

describe('mailbox cursors', () => {
  it("the retention floor is now − 179 days in the function's cursor format, with the smallest id", () => {
    expect(RETENTION_FLOOR_MS).toBe(179 * DAY_MS);
    expect(RESTORED_CURSOR_PREFIX).toBe('r:');
    const ms = NOW.getTime() - 179 * DAY_MS;
    expect(retentionFloorCursor(NOW)).toBe(`${Math.floor(ms / 1000)}.123000000.-`);
    expect(retentionFloorCursor(new Date(Date.UTC(2027, 0, 1)))).toBe(`${(Date.UTC(2027, 0, 1) - 179 * DAY_MS) / 1000}.0.-`);
  });

  it('pullStart sends a plain cursor as it is; a marked one becomes the retention floor when newer than it, else the cursor it marks', () => {
    const floor = retentionFloorCursor(NOW);
    expect(pullStart(null, NOW)).toBeNull();
    expect(pullStart('1765000000.0.abc-1-2', NOW)).toBe('1765000000.0.abc-1-2');
    expect(pullStart('7', NOW)).toBe('7');

    // A restore of a recent backup (or an update from phase 1): re-read everything the mailbox still holds.
    expect(pullStart(`r:${cursorAt(NOW.getTime() - DAY_MS)}`, NOW)).toBe(floor);
    expect(pullStart(`r:${cursorAt(NOW.getTime() - 60_000, '-')}`, NOW)).toBe(floor);
    // A cursor older than the floor is sent as it is: a 410 then says history this register never read has expired.
    const old = cursorAt(NOW.getTime() - 200 * DAY_MS);
    expect(pullStart(`r:${old}`, NOW)).toBe(old);
    const atFloor = cursorAt(NOW.getTime() - 179 * DAY_MS, 'x');
    expect(pullStart(`r:${atFloor}`, NOW)).toBe(atFloor);
    const [s, n] = floor.split('.');
    expect(pullStart(`r:${s}.${Number(n) + 1}.x`, NOW)).toBe(floor);
    // A marked cursor that is not the function's (the demo's in-memory mailbox counts bundles): re-read it all.
    expect(pullStart('r:7', NOW)).toBe(floor);
    expect(pullStart('r:', NOW)).toBe(floor);
    expect(pullStart('r:r:7', NOW)).toBe(floor);
    // Computed at request time.
    const later = new Date(NOW.getTime() + 30 * DAY_MS);
    expect(pullStart(`r:${cursorAt(NOW.getTime() - DAY_MS)}`, later)).toBe(retentionFloorCursor(later));
  });

  it('cursorToStore keeps the mark while a re-read from it is before C, then stores the plain cursor', () => {
    const c = cursorAt(NOW.getTime() - DAY_MS, 'MmMmMmMmMmMmMmMmMmMm');
    const marked = `r:${c}`;
    // Plain start: the page's cursor, whatever it is.
    expect(cursorToStore(c, cursorAt(NOW.getTime() - 10 * DAY_MS))).toBe(cursorAt(NOW.getTime() - 10 * DAY_MS));
    expect(cursorToStore(null, '7')).toBe('7');
    expect(cursorToStore(null, null)).toBeNull();
    // A re-read still before C keeps the mark, so an interrupted one starts again from the (later) floor.
    expect(cursorToStore(marked, retentionFloorCursor(NOW))).toBe(marked);
    expect(cursorToStore(marked, cursorAt(NOW.getTime() - 100 * DAY_MS))).toBe(marked);
    expect(cursorToStore(marked, cursorAt(NOW.getTime() - DAY_MS, 'MmMmMmMmMmMmMmMmMmMl'))).toBe(marked);
    // At C or past it, the re-read covers everything C did: the plain cursor.
    expect(cursorToStore(marked, c)).toBe(c);
    expect(cursorToStore(marked, cursorAt(NOW.getTime() - DAY_MS, 'MmMmMmMmMmMmMmMmMmMn'))).toBe(cursorAt(NOW.getTime() - DAY_MS, 'MmMmMmMmMmMmMmMmMmMn'));
    expect(cursorToStore(marked, cursorAt(NOW.getTime() - 60_000, '-'))).toBe(cursorAt(NOW.getTime() - 60_000, '-'));
    // A page without a cursor of the function's: the mark stays.
    expect(cursorToStore(marked, null)).toBe(marked);
    expect(cursorToStore(marked, '7')).toBe(marked);
    // A marked cursor that is not the function's (the demo's in-memory index): nothing ages into a 410 there.
    expect(cursorToStore('r:7', '3')).toBe('3');
  });

  it("indexCursor reads the in-memory mailboxes' cursors: the index after the last item read, else the start", () => {
    expect(indexCursor(null, 5)).toBe(0);
    expect(indexCursor('3', 5)).toBe(3);
    expect(indexCursor('9', 5)).toBe(5);
    expect(indexCursor('-2', 5)).toBe(0);
    expect(indexCursor(retentionFloorCursor(NOW), 5)).toBe(0);
    expect(indexCursor('x', 5)).toBe(0);
  });
});
