import type { ApplyResult } from '../../data/repos/sync-apply';
import { signEvents } from '../register-identity';
import type { Digest, HaveVector, SyncEvent } from '../sync-types';
import { testIdentity } from '../test-registers.spec-util';
import type { LiveLog } from './live-mesh';

/**
 * An in-memory LiveLog for the mesh's specs: one log per origin (this register's own included), keyed by seq.
 *
 * - held(): per origin, the contiguous run it stores from seq 1 (0 when it lacks seq 1);
 * - have(): the same, unless raise() lifted the coverage above it, as a snapshot does (spec "What a register has"),
 *   then on over the events stored right after it;
 * - events(): the contiguous run after a seq, stopping at the first one it lacks. Another origin's carry its proof, as
 *   SyncRepo keeps them: those put() stored get it here (the origin must be a test register); its own have none;
 * - apply(): stores what it lacks (applied) and skips what it has, like SyncRepo.applyRemote; an event marked with
 *   refuse() is not stored (as SyncRepo quarantines one, or refuses one as malformed without recording it); every
 *   event handed to it is counted per (origin, seq), so a spec can check that each reached this register exactly once.
 * - digest(): what setDigest() set last; until then each table is the hash of '' (SyncRepo.digest of no rows).
 * - replaced(): the ids replace() named (register ids a recorded announcement replaced).
 */

/** SHA-256 of the empty string, lowercase hex: SyncRepo.digest's hash of a table without synced rows. */
export const EMPTY_TABLE_HASH = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

/** The clock of liveEvent's events: before any time the specs set, so no event is ever ahead of a register's clock. */
const BASE_MS = Date.UTC(2026, 11, 1, 12, 0, 0);

/** Origin `origin`'s event `seq`, as its trigger would log it: a product of its own. `payload` replaces the default. */
export function liveEvent(origin: string, seq: number, payload?: Record<string, unknown>): SyncEvent {
  const o = origin.toLowerCase();
  return {
    seq,
    hlc: `${String(BASE_MS + seq).padStart(15, '0')}.000000.${o}`,
    kind: 'product',
    entityId: `${o.slice(0, 24)}${String(seq).padStart(12, '0')}`,
    payload: payload ?? { code: `${o.slice(-2)}-${seq}`, description: `Producto ${seq}`, price: 1000 + seq },
  };
}

export class MemoryLiveLog implements LiveLog {
  readonly selfId: string;
  /** Every apply call, in order: its origin, seqs, and Date.now() when it was made. */
  readonly applies: { origin: string; seqs: number[]; at: number }[] = [];
  /** Every markSeen call, in order. */
  readonly seen: { registerId: string; at: number }[] = [];
  /** Runs before each apply: a spec holds an apply in flight with it, or makes it fail. */
  beforeApply: ((origin: string, events: SyncEvent[]) => Promise<void> | void) | null = null;
  /** Runs before each events() read: a spec holds a stream in the middle of preparing a bundle with it. */
  beforeEvents: ((origin: string, afterSeq: number) => Promise<void> | void) | null = null;
  /** Runs before each digest() read: a spec writes between a digest's reads with it. */
  beforeDigest: (() => Promise<void> | void) | null = null;

  private readonly logs = new Map<string, Map<number, SyncEvent>>();
  private readonly refused = new Set<string>();
  private readonly raised = new Map<string, number>();
  private readonly counts = new Map<string, number>();
  private tables: Digest = { product: EMPTY_TABLE_HASH, client: EMPTY_TABLE_HASH, invoice: EMPTY_TABLE_HASH };
  private readonly replacedIds = new Set<string>();

  constructor(selfId: string, own = 0) {
    this.selfId = selfId.toLowerCase();
    this.append(own);
  }

  /** Logs `n` new own events (local changes), seqs after the last; `payload` gives each one's payload. */
  append(n = 1, payload?: (seq: number) => Record<string, unknown>): void {
    const last = this.max(this.selfId);
    this.put(
      this.selfId,
      Array.from({ length: n }, (_, i) => last + 1 + i),
      payload,
    );
  }

  /** Stores origin's events `seqs` as already recorded (a relay's log, or what a mailbox pull brought). */
  put(origin: string, seqs: Iterable<number>, payload?: (seq: number) => Record<string, unknown>): void {
    const log = this.log(origin, true);
    for (const seq of seqs) log.set(seq, liveEvent(origin, seq, payload?.(seq)));
  }

  /** Stores one event of origin as already recorded, whatever its kind (a `register` announcement, say). */
  record(origin: string, event: SyncEvent): void {
    this.log(origin, true).set(event.seq, event);
  }

  /** apply() will not store origin's event `seq` (it reports it quarantined), so coverage stays below it. */
  refuse(origin: string, seq: number): void {
    this.refused.add(`${origin.toLowerCase()}:${seq}`);
  }

  /** Lifts origin's coverage to `seq`, as a snapshot does; held() is unchanged. */
  raise(origin: string, seq: number): void {
    const o = origin.toLowerCase();
    this.raised.set(o, Math.max(this.raised.get(o) ?? 0, seq));
  }

  /** A recorded announcement replaced these register ids (a register that turned sync off and on again). */
  replace(...ids: string[]): void {
    for (const id of ids) this.replacedIds.add(id.toLowerCase());
  }

  async replaced(): Promise<string[]> {
    return [...this.replacedIds];
  }

  /** What digest() returns from now on. */
  setDigest(tables: Digest): void {
    this.tables = { ...tables };
  }

  /** The seqs of origin it stores, in order. */
  seqs(origin: string): number[] {
    return [...this.log(origin).keys()].sort((x, y) => x - y);
  }

  /** How many times origin's event `seq` was handed to apply. */
  delivered(origin: string, seq: number): number {
    return this.counts.get(`${origin.toLowerCase()}:${seq}`) ?? 0;
  }

  /** `origin:seq` of every event handed to apply more than once. */
  duplicates(): string[] {
    return [...this.counts].filter(([, n]) => n > 1).map(([key]) => key);
  }

  async have(): Promise<HaveVector> {
    const out: HaveVector = {};
    for (const origin of new Set([...this.logs.keys(), ...this.raised.keys()])) {
      const log = this.log(origin);
      let covered = Math.max(this.prefix(origin), this.raised.get(origin) ?? 0);
      while (log.has(covered + 1)) covered++;
      out[origin] = covered;
    }
    return out;
  }

  async held(): Promise<HaveVector> {
    const out: HaveVector = {};
    for (const origin of new Set([...this.logs.keys(), ...this.raised.keys()])) out[origin] = this.prefix(origin);
    return out;
  }

  async events(origin: string, afterSeq: number, limit: number): Promise<SyncEvent[]> {
    await this.beforeEvents?.(origin, afterSeq);
    const log = this.log(origin);
    const out: SyncEvent[] = [];
    for (let seq = afterSeq + 1; out.length < limit && log.has(seq); seq++) out.push(log.get(seq)!);
    if (origin.toLowerCase() === this.selfId || out.every((e) => e.sig !== undefined)) return out;
    const signer = await testIdentity(origin);
    return Promise.all(out.map(async (e) => (e.sig === undefined ? (await signEvents(signer, [e]))[0] : e)));
  }

  async apply(origin: string, events: SyncEvent[]): Promise<ApplyResult> {
    await this.beforeApply?.(origin, events);
    const o = origin.toLowerCase();
    this.applies.push({ origin: o, seqs: events.map((e) => e.seq), at: Date.now() });
    const log = this.log(o, true);
    let applied = 0;
    let quarantined = 0;
    for (const e of events) {
      const key = `${o}:${e.seq}`;
      this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
      if (this.refused.has(key)) {
        quarantined++;
      } else if (!log.has(e.seq)) {
        log.set(e.seq, e);
        applied++;
      }
    }
    return { applied, skipped: events.length - applied - quarantined, conflicts: [], quarantined };
  }

  async digest(): Promise<Digest> {
    await this.beforeDigest?.();
    return { ...this.tables };
  }

  async markSeen(registerId: string, at: Date): Promise<void> {
    this.seen.push({ registerId: registerId.toLowerCase(), at: at.getTime() });
  }

  /** Origin's log; a read of an origin it never stored gets an empty one that is not kept (have() does not name it). */
  private log(origin: string, create = false): Map<number, SyncEvent> {
    const o = origin.toLowerCase();
    const log = this.logs.get(o) ?? new Map<number, SyncEvent>();
    if (create) this.logs.set(o, log);
    return log;
  }

  private max(origin: string): number {
    let max = 0;
    for (const seq of this.log(origin).keys()) max = Math.max(max, seq);
    return max;
  }

  private prefix(origin: string): number {
    const log = this.log(origin);
    let seq = 0;
    while (log.has(seq + 1)) seq++;
    return seq;
  }
}
