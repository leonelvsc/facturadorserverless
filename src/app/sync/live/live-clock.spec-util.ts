import { expect, vi } from 'vitest';

/**
 * Fake time for the live specs (mesh, integration, service). Timers are vi's fake ones, but crypto.subtle and the gzip
 * streams of bundles run for real, outside the fake clock. trackAsyncWork() counts those calls in flight; settle()
 * waits (on real turns of the event loop) until none is pending; advance() moves the fake clock one second at a time
 * and settles after each, so every step of a negotiation or an exchange happens within the second its timer fired.
 *
 * A message sent from inside a timer reaches the other end in the next step (fake timers delay a 0 ms timeout set
 * during a tick by 1 ms), so assertions on what arrived wait with advanceUntil, and timing assertions read the `at` of
 * FakeLinkNetwork.sent.
 */

let pending = 0;

/**
 * Counts every crypto.subtle call that can be in flight (sealing, opening, signing, verifying, deriving keys) and the Response reads that
 * end the bundles' gzip streams. Call in beforeEach, after vi.useFakeTimers(); vi.restoreAllMocks() undoes it.
 */
export function trackAsyncWork(): void {
  pending = 0;
  const subtle = crypto.subtle;
  for (const name of ['encrypt', 'decrypt', 'importKey', 'exportKey', 'deriveKey', 'deriveBits', 'digest', 'generateKey', 'sign', 'verify'] as const) {
    const original = subtle[name].bind(subtle) as (...a: unknown[]) => Promise<unknown>;
    vi.spyOn(subtle, name).mockImplementation(((...args: unknown[]) => track(original(...args))) as never);
  }
  const read = Response.prototype.arrayBuffer;
  vi.spyOn(Response.prototype, 'arrayBuffer').mockImplementation(function (this: Response) {
    return track(read.call(this));
  });
}

function track<T>(p: Promise<T>): Promise<T> {
  pending++;
  const done = () => {
    pending--;
  };
  p.then(done, done);
  return p;
}

/** The longest settle() waits, in real time, for the work in flight (a few large bundles gzip in well under that). */
const SETTLE_LIMIT_MS = 30_000;

/** Each fake tick starts with a real turn of the event loop: microtasks drain and finished crypto and gzip call back. */
export async function settle(): Promise<void> {
  const started = vi.getRealSystemTime();
  for (let quiet = 0; quiet < 2; ) {
    if (vi.getRealSystemTime() - started > SETTLE_LIMIT_MS) throw new Error('The live specs did not settle');
    await vi.advanceTimersByTimeAsync(0);
    quiet = pending === 0 ? quiet + 1 : 0;
  }
}

/** Moves the fake clock `ms` forward, one second (or what is left) at a time, settling after each step. */
export async function advance(ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 1_000) {
    await vi.advanceTimersByTimeAsync(Math.min(1_000, left));
    await settle();
  }
}

/** Advances a second at a time until `done()` holds, failing after `maxMs`. */
export async function advanceUntil(done: () => boolean, maxMs: number): Promise<void> {
  for (let t = 0; t < maxMs && !done(); t += 1_000) await advance(1_000);
  expect(done(), `within ${maxMs} ms`).toBe(true);
}

/** advanceUntil with a check that reads a database: advances a second at a time until it resolves true. */
export async function advanceUntilAsync(done: () => Promise<boolean>, maxMs: number): Promise<void> {
  for (let t = 0; t < maxMs; t += 1_000) {
    if (await done()) return;
    await advance(1_000);
  }
  expect(await done(), `within ${maxMs} ms`).toBe(true);
}
