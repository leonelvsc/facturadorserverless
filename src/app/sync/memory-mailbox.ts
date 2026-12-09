import { indexCursor } from './mailbox-cursor';
import { IncomingBundle, Mailbox, OutgoingBundle, PullResult } from './sync-types';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
/** Like the function's: an overlap pull starts this long before the cursor's bundle. */
const OVERLAP_MS = 5_000;

/** In-memory mailbox for tests and the demo, with the paging semantics of the function. The cursor is the index after the last bundle returned. */
export class MemoryMailbox implements Mailbox {
  private readonly bundles: IncomingBundle[] = [];

  async push(bundle: OutgoingBundle): Promise<void> {
    this.add({ ...bundle, id: `${bundle.registerId}-${bundle.fromSeq}-${bundle.toSeq}`, at: new Date().toISOString() });
  }

  /** Adds bundles as another register would have left them (the demo's simulated register). */
  seed(bundles: IncomingBundle[]): void {
    for (const b of bundles) this.add(b);
  }

  /**
   * Like the function: `limit` is an integer from 1 to 100 (the function answers 400 otherwise), and when nothing is
   * new the cursor is the `after` passed in; it is null only for an empty mailbox read without one. With `overlap`, the
   * page starts at the first bundle whose `at` is at most 5 s before the `at` of the bundle before the cursor, so it
   * re-reads what was stored just before it; the cursor is still the index after the last bundle returned.
   */
  async pull(after: string | null, limit = DEFAULT_LIMIT, opts: { overlap?: boolean } = {}): Promise<PullResult> {
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
      throw new RangeError(`limit must be an integer from 1 to ${MAX_LIMIT}, got ${limit}`);
    }
    const start = opts.overlap ? this.overlapStart(this.index(after)) : this.index(after);
    const page = this.bundles.slice(start, start + limit);
    const end = start + page.length;
    const cursor = page.length > 0 ? String(end) : after;
    return { bundles: page.map((b) => ({ ...b })), cursor, more: end < this.bundles.length };
  }

  private index(after: string | null): number {
    return indexCursor(after, this.bundles.length);
  }

  private overlapStart(cursor: number): number {
    if (cursor === 0) return 0;
    const from = Date.parse(this.bundles[cursor - 1].at) - OVERLAP_MS;
    const i = this.bundles.findIndex((b) => Date.parse(b.at) >= from);
    return i < 0 || i > cursor ? cursor : i;
  }

  private add(b: IncomingBundle): void {
    if (!this.bundles.some((x) => x.id === b.id)) this.bundles.push({ ...b });
  }
}
