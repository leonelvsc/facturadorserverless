/**
 * The pull cursor a register keeps in `sync_state.pull_cursor`, and the one marker it may carry.
 *
 * Migration 4 marks the cursor `C` as `r:C` (src/app/data/migrations.ts) on an update from phase 1. A backup restore
 * re-runs the migrations but puts the cursor back as it was (restoreDatabaseSql): it replaces no sync table, so there
 * is nothing to read again. The marked cursor is resolved when the next pull is sent (pullStart):
 * - If `C` is newer than the mailbox's retention floor (now − 179 days), the pull starts at the floor, so it re-reads
 *   everything the mailbox still holds. This includes v2 bundles a phase-1 register skipped as undecryptable (Review
 *   Focus 1).
 * - Otherwise `C` itself is sent, and a 410 `cursor_expired` is then genuine: bundles this register never read may have
 *   expired.
 *
 * The mark stays stored until the re-read reaches C (cursorToStore); after that, the plain cursor replaces it. An
 * interrupted re-read therefore starts again from the floor of its own time. It never leaves behind a plain cursor
 * from about 179 days ago, which would later age into a false 410. Angular-free, no imports.
 */

/** Migration 4's mark on a cursor that must be re-read from the retention floor. */
export const RESTORED_CURSOR_PREFIX = 'r:';

/** One day less than the mailbox's 180-day retention, so a clock a little off never makes the floor itself expire. */
export const RETENTION_FLOOR_MS = 179 * 86_400_000;

/** The function's cursor format (functions/src/wire.ts): `<seconds>.<nanos>.<id>`. */
const CURSOR = /^(\d{1,12})\.(\d{1,9})\.([A-Za-z0-9-]{1,100})$/;
/** The smallest id a cursor may carry: a cursor at a time with it reads every bundle stored at that time. */
const FLOOR_ID = '-';

interface Position {
  seconds: number;
  nanos: number;
  id: string;
}

/** Where a cursor of the function points, or null for anything else (the demo's in-memory index, say). */
function position(cursor: string): Position | null {
  const m = CURSOR.exec(cursor);
  if (m === null || Number(m[2]) > 999_999_999) return null;
  return { seconds: Number(m[1]), nanos: Number(m[2]), id: m[3] };
}

/** Negative, zero or positive as `a` is before, at or after `b`, in the function's order: time, then id. */
function compare(a: Position, b: Position): number {
  return a.seconds - b.seconds || a.nanos - b.nanos || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** A cursor at now − RETENTION_FLOOR_MS, in the function's format, that reads every bundle stored since. */
export function retentionFloorCursor(now: Date): string {
  const ms = now.getTime() - RETENTION_FLOOR_MS;
  const seconds = Math.floor(ms / 1000);
  return `${seconds}.${(ms - seconds * 1000) * 1_000_000}.${FLOOR_ID}`;
}

/**
 * The `after` a pull sends for the stored cursor, computed at request time: a plain cursor (or null) as it is; a
 * marked one (`r:C`) becomes the retention floor when C is newer than it or is not a cursor of the function, else C.
 */
export function pullStart(cursor: string | null, now: Date): string | null {
  if (cursor === null || !cursor.startsWith(RESTORED_CURSOR_PREFIX)) return cursor;
  const marked = cursor.slice(RESTORED_CURSOR_PREFIX.length);
  const floor = retentionFloorCursor(now);
  const at = position(marked);
  const floorAt = position(floor);
  if (at === null || floorAt === null) return floor;
  const newer = at.seconds > floorAt.seconds || (at.seconds === floorAt.seconds && at.nanos > floorAt.nanos);
  return newer ? floor : marked;
}

/**
 * What to store after a page of a pull whose stored cursor was `start` when the cycle began. If `start` is a marked
 * cursor `r:C` and the page's cursor is still before C (or is not the function's cursor), store the mark itself.
 * Otherwise store the page's cursor: a page at or past C has re-read everything C covered. A marked cursor whose C is
 * not the function's (the demo's in-memory index) gets the page's cursor, because nothing ages into a 410 there.
 */
export function cursorToStore(start: string | null, page: string | null): string | null {
  if (start === null || !start.startsWith(RESTORED_CURSOR_PREFIX)) return page;
  const marked = position(start.slice(RESTORED_CURSOR_PREFIX.length));
  if (marked === null) return page;
  const reached = page === null ? null : position(page);
  return reached !== null && compare(reached, marked) >= 0 ? page : start;
}

/**
 * The cursor of the in-memory mailbox and hubs (MemoryMailbox, MemorySignalHub, MemoryRoomHub): the index after the
 * last item read, clamped to `length`. Anything else, the function's cursors included, reads from the start.
 */
export function indexCursor(after: string | null, length: number): number {
  return Math.min(Math.max(Number(after ?? 0) || 0, 0), length);
}
