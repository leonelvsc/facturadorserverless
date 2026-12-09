/**
 * This device's clock against the sync server's (spec 2026-12-08-phase2-leftovers). The server runs on Google's
 * infrastructure, whose clocks are disciplined by atomic clocks and GPS; a browser cannot speak NTP, so the offset is
 * estimated the way NTP does over its answers: offset = server time − the midpoint of the request's round trip, within
 * ± half the round trip (plus the resolution of the server's time). Of the samples seen in the last SAMPLE_TTL_MS, the
 * one with the shortest round trip wins; a sample that disagrees with it beyond both uncertainties means this clock was
 * changed, and replaces it at once.
 *
 * Samples come from the signals route's `now` (milliseconds) and from the HTTP Date header of every signed sync
 * request (seconds). Used for the live signals' freshness, the "reloj desfasado" hint (skewed: surely more than
 * CLOCK_OFF_MS off) and the mailbox's retention floor.
 *
 * No Angular and no PGlite: only relative imports (the live modules load it as is).
 */

/** The hint shows when this clock is surely more than this far from the server's, either way. */
export const CLOCK_OFF_MS = 30_000;
/** A best sample is kept this long; then the next one replaces it, whatever its round trip. */
export const SAMPLE_TTL_MS = 600_000;

export interface ClockSample {
  /** The server's time in the answer, ms since the epoch. */
  serverMs: number;
  /** This device's clock when the request went out, and when its answer arrived. */
  sentAt: number;
  receivedAt: number;
  /** How coarse the server's time is: 0 for the signals route's `now`, 1000 for an HTTP Date header (truncated). */
  resolutionMs: number;
}

interface Estimate {
  offset: number;
  uncertainty: number;
  at: number;
}

export class ServerClock {
  private best: Estimate | null = null;
  private readonly listeners: (() => void)[] = [];

  constructor(private readonly local: () => number = () => Date.now()) {}

  observe(s: ClockSample): void {
    const rtt = s.receivedAt - s.sentAt;
    if (!Number.isFinite(s.serverMs) || !Number.isFinite(rtt) || rtt < 0 || s.resolutionMs < 0) return;
    const estimate: Estimate = {
      offset: s.serverMs + s.resolutionMs / 2 - (s.sentAt + s.receivedAt) / 2,
      uncertainty: rtt / 2 + s.resolutionMs / 2,
      at: s.receivedAt,
    };
    const before = this.skewed();
    const best = this.best;
    const stale = best === null || this.local() - best.at > SAMPLE_TTL_MS;
    const changed = best !== null && Math.abs(estimate.offset - best.offset) > estimate.uncertainty + best.uncertainty;
    if (stale || changed || estimate.uncertainty <= best.uncertainty) this.best = estimate;
    if (this.skewed() !== before) for (const l of this.listeners) l();
  }

  /** Server time minus this clock, ms; null before any sample. */
  offset(): number | null {
    return this.best === null ? null : this.best.offset;
  }

  /** How far off offset() may be, ms; null before any sample. */
  uncertainty(): number | null {
    return this.best === null ? null : this.best.uncertainty;
  }

  /** The server's time now as best known: this clock plus the offset (this clock alone before any sample). */
  now(): number {
    return this.local() + (this.best?.offset ?? 0);
  }

  /** Surely more than CLOCK_OFF_MS off the server's time; null before any sample. */
  skewed(): boolean | null {
    if (this.best === null) return null;
    return Math.abs(this.best.offset) - this.best.uncertainty > CLOCK_OFF_MS;
  }

  /** `listener` runs whenever skewed() changes. */
  onSkewChange(listener: () => void): void {
    this.listeners.push(listener);
  }
}

/** An HTTP Date header (RFC 9110, one-second resolution) as a sample; null when absent or unreadable. */
export function httpDateSample(date: string | null, sentAt: number, receivedAt: number): ClockSample | null {
  if (date === null) return null;
  const serverMs = Date.parse(date);
  return Number.isFinite(serverMs) ? { serverMs, sentAt, receivedAt, resolutionMs: 1_000 } : null;
}
