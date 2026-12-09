import type { AfipEnv } from '../../afip/transport';
import type { AccessTicket, TicketCache } from '../../afip/wsaa-client';
import { toIsoTimestamp } from '../convert';
import type { DatabaseLike } from '../database';

/** WSAA access tickets per (environment, CUIT, service), table afip_ticket. Never log what it returns. */
export class TicketCacheRepo implements TicketCache {
  constructor(private readonly db: DatabaseLike) {}

  async get(env: AfipEnv, cuit: string, service: string): Promise<AccessTicket | null> {
    const [r] = await this.db.query<{ token: string; sign: string; expires_at: Date | string }>(
      'select token, sign, expires_at from afip_ticket where environment = $1 and cuit = $2 and service = $3',
      [env, cuit, service],
    );
    return r ? { token: r.token, sign: r.sign, expiresAt: toIsoTimestamp(r.expires_at) } : null;
  }

  async put(env: AfipEnv, cuit: string, service: string, t: AccessTicket): Promise<void> {
    await this.db.save((tx) =>
      tx.query(
        `insert into afip_ticket (environment, cuit, service, token, sign, expires_at)
         values ($1, $2, $3, $4, $5, $6::timestamptz)
         on conflict (environment, cuit, service) do update set
           token = excluded.token, sign = excluded.sign, expires_at = excluded.expires_at, updated_at = now()`,
        [env, cuit, service, t.token, t.sign, t.expiresAt],
      ),
    );
  }
}
