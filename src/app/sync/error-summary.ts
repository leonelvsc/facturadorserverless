/**
 * What may be logged of an error: its name and code only. Messages of database errors can quote row values, and
 * transport or crypto errors can carry keys, payloads, SDP or ICE candidates. Every module that logs a sync failure
 * uses this one; none copies it.
 *
 * Angular-free and dependency-free, so the live modules (and the WebRTC browser test) can import it.
 */
export function errorSummary(e: unknown): { name: string; code?: unknown } {
  if (typeof e !== 'object' || e === null) return { name: typeof e };
  const name = e instanceof Error ? e.name : 'Error';
  return 'code' in e ? { name, code: e.code } : { name };
}
