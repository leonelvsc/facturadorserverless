const pad = (n: number): string => String(n).padStart(2, '0');

/** Argentina has no DST: fixed UTC-03:00, e.g. 2026-12-05T12:00:00-03:00. */
export function formatAfipDateTime(d: Date): string {
  const l = new Date(d.getTime() - 3 * 3600_000);
  return (
    `${l.getUTCFullYear()}-${pad(l.getUTCMonth() + 1)}-${pad(l.getUTCDate())}` +
    `T${pad(l.getUTCHours())}:${pad(l.getUTCMinutes())}:${pad(l.getUTCSeconds())}-03:00`
  );
}

/** Login ticket request, valid from 10 minutes ago (clock skew) to 10 minutes ahead. */
export function buildTra(service: string, now: Date): string {
  const uniqueId = Math.floor(now.getTime() / 1000);
  const gen = formatAfipDateTime(new Date(now.getTime() - 10 * 60_000));
  const exp = formatAfipDateTime(new Date(now.getTime() + 10 * 60_000));
  return (
    '<?xml version="1.0" encoding="UTF-8"?><loginTicketRequest version="1.0"><header>' +
    `<uniqueId>${uniqueId}</uniqueId><generationTime>${gen}</generationTime><expirationTime>${exp}</expirationTime>` +
    `</header><service>${service}</service></loginTicketRequest>`
  );
}
