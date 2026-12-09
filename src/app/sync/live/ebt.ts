import type { SyncEvent } from '../sync-types';
import type { OriginHave } from './live-messages';

/**
 * The pure parts of the live exchange (spec "What flows", after Secure Scuttlebutt's epidemic broadcast trees): which
 * connected register each origin's events come from, and the in-order buffer the received events go through. Time is
 * injected, so the specs run them without a clock.
 *
 * Loadable by the WebRTC browser test: no Angular, no PGlite, only relative imports.
 */

/** How long another connected register must hold more of an origin than its upstream before the want moves to it. */
export const UPSTREAM_LAG_MS = 3_000;
/** Events of one origin a register keeps waiting for an earlier one; a bundle that would keep more is dropped. */
export const MAX_EARLY_PER_ORIGIN = 5_000;
/** Events per live bundle at most (as the mailbox's bundles). */
export const LIVE_BATCH = 500;
/** New events are pushed this long after the first change, so a burst goes in one bundle. */
export const PUSH_DEBOUNCE_MS = 300;

/** The highest `held` of origin among `ids` (ties: the lowest id); null when `ids` is empty. */
function best(origin: string, ids: readonly string[], open: ReadonlyMap<string, OriginHave>): string | null {
  let chosen: string | null = null;
  let chosenHeld = -1;
  for (const id of ids) {
    const held = open.get(id)?.[origin]?.held ?? 0;
    if (held > chosenHeld || (held === chosenHeld && chosen !== null && id < chosen)) {
      chosen = id;
      chosenHeld = held;
    }
  }
  return chosen;
}

/**
 * Per origin register, the connected register its events come from (its upstream):
 * - the origin itself while it is connected (at once, even before its first `have`);
 * - otherwise the connected register whose `have` holds the most of it (`held`, the contiguous run it can relay, not the
 *   coverage: a register covered by a snapshot holds no events), ties to the lowest id;
 * - kept while it is connected, unless another connected register holds more of that origin than both the upstream (by
 *   its last `have`) and this register itself, continuously for more than UPSTREAM_LAG_MS: then the want moves to the
 *   one holding the most. Counting what this register has keeps a `have` that is merely fresher than the upstream's
 *   (the upstream pushes live, its `have` comes every 5 s) from moving the want. Losing the upstream's link picks again
 *   at once.
 *
 * The origins are those the connected registers' `have`s name, never this register. Ids are compared in lower case.
 */
export class UpstreamTable {
  private readonly selfId: string;
  /** Origin → its upstream. */
  private readonly chosen = new Map<string, string>();
  /** Origin → since when some connected register holds more of it than its upstream. */
  private readonly aheadSince = new Map<string, number>();

  constructor(
    selfId: string,
    private readonly now: () => number,
  ) {
    this.selfId = selfId.toLowerCase();
  }

  /**
   * Takes each open link's latest `have` (an empty one until it arrives) and how far this register has each origin
   * (`own`: its coverage, or the last event handed to its log; it is never a candidate itself), and returns the origins whose upstream changed to another connected register. An
   * origin no connected register names any more loses its upstream silently: there is no one to tell.
   */
  update(open: ReadonlyMap<string, OriginHave>, own: Readonly<Record<string, number>> = {}): Map<string, { from: string | null; to: string }> {
    const now = this.now();
    const ownHeld = new Map(Object.entries(own).map(([origin, held]) => [origin.toLowerCase(), held]));
    const peers = new Map<string, OriginHave>();
    for (const [id, have] of open) {
      const lowered: OriginHave = {};
      for (const [origin, entry] of Object.entries(have)) lowered[origin.toLowerCase()] = entry;
      peers.set(id.toLowerCase(), lowered);
    }
    const origins = new Set<string>();
    for (const have of peers.values()) {
      for (const origin of Object.keys(have)) if (origin !== this.selfId) origins.add(origin);
    }
    for (const origin of [...this.chosen.keys()]) {
      if (origins.has(origin)) continue;
      this.chosen.delete(origin);
      this.aheadSince.delete(origin);
    }
    const changes = new Map<string, { from: string | null; to: string }>();
    for (const origin of origins) {
      const from = this.chosen.get(origin) ?? null;
      const to = this.choose(origin, from, peers, ownHeld.get(origin) ?? 0, now);
      if (to === null || to === from) continue;
      this.chosen.set(origin, to);
      this.aheadSince.delete(origin);
      changes.set(origin, { from, to });
    }
    return changes;
  }

  upstream(origin: string): string | null {
    return this.chosen.get(origin.toLowerCase()) ?? null;
  }

  /** The origins with an upstream. */
  origins(): string[] {
    return [...this.chosen.keys()];
  }

  /** Per origin (lower case), whether this register wants its events from `peerId`: only from its upstream. */
  wants(peerId: string, origins: Iterable<string>): Record<string, boolean> {
    const peer = peerId.toLowerCase();
    const out: Record<string, boolean> = {};
    for (const o of origins) {
      const origin = o.toLowerCase();
      out[origin] = origin !== this.selfId && this.chosen.get(origin) === peer;
    }
    return out;
  }

  private choose(origin: string, current: string | null, peers: ReadonlyMap<string, OriginHave>, ownHeld: number, now: number): string | null {
    if (peers.has(origin)) return origin;
    const candidates = [...peers.keys()].filter((id) => peers.get(id)![origin] !== undefined);
    if (current === null || !candidates.includes(current)) {
      this.aheadSince.delete(origin);
      return best(origin, candidates, peers);
    }
    const bar = Math.max(peers.get(current)![origin].held, ownHeld);
    const ahead = candidates.filter((id) => peers.get(id)![origin].held > bar);
    if (ahead.length === 0) {
      this.aheadSince.delete(origin);
      return current;
    }
    const since = this.aheadSince.get(origin) ?? now;
    this.aheadSince.set(origin, since);
    return now - since > UPSTREAM_LAG_MS ? best(origin, ahead, peers) : current;
  }
}

/**
 * Per origin, the events received live wait here until they can be applied in sequence order (spec: "events of one
 * origin are applied strictly in sequence order"). `next` is the seq expected next (1 for an origin never reset):
 * - a seq below it is dropped (already delivered);
 * - the seq equal to it is ready, and so are the held ones that follow it without a gap;
 * - a seq above it is held.
 * A batch that would leave more than `max` held for its origin is refused whole: nothing of it is kept, and nothing
 * already held is lost.
 */
export class InOrderBuffer {
  private readonly next = new Map<string, number>();
  private readonly held = new Map<string, Map<number, SyncEvent>>();

  constructor(private readonly max = MAX_EARLY_PER_ORIGIN) {}

  /** The seq expected next for origin. */
  expected(origin: string): number {
    return this.next.get(origin.toLowerCase()) ?? 1;
  }

  /** The origins with events waiting for an earlier one. */
  waiting(): string[] {
    return [...this.held.keys()];
  }

  /** The origins with an expected seq set (by a reset, or by events offered). */
  origins(): string[] {
    return [...this.next.keys()];
  }

  /** Sets the seq expected next for origin, dropping what is held below it. */
  reset(origin: string, next: number): void {
    const o = origin.toLowerCase();
    this.next.set(o, next);
    const held = this.held.get(o);
    if (held === undefined) return;
    for (const seq of held.keys()) if (seq < next) held.delete(seq);
    if (held.size === 0) this.held.delete(o);
  }

  offer(origin: string, events: SyncEvent[]): { ready: SyncEvent[]; overflow: boolean } {
    const o = origin.toLowerCase();
    const next = this.expected(o);
    const held = this.held.get(o) ?? new Map<number, SyncEvent>();
    const added = new Map<number, SyncEvent>();
    for (const e of events) {
      if (e.seq >= next && !held.has(e.seq) && !added.has(e.seq)) added.set(e.seq, e);
    }
    const ready: SyncEvent[] = [];
    let seq = next;
    for (let e = added.get(seq) ?? held.get(seq); e !== undefined; e = added.get(seq) ?? held.get(seq)) {
      ready.push(e);
      seq++;
    }
    if (held.size + added.size - ready.length > this.max) return { ready: [], overflow: true };
    for (const [s, e] of added) held.set(s, e);
    for (const e of ready) held.delete(e.seq);
    this.next.set(o, seq);
    if (held.size > 0) this.held.set(o, held);
    else this.held.delete(o);
    return { ready, overflow: false };
  }
}
