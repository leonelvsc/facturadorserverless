import type { SimState, SimStateStore } from '../../afip/simulated/simulated-afip';
import { jsonParam } from '../convert';
import type { DatabaseLike } from '../database';

/** The simulated AFIP's numbering and issued invoices, persisted in the demo database. */
export class SimStateRepo implements SimStateStore {
  constructor(private readonly db: DatabaseLike) {}

  async load(): Promise<SimState | null> {
    const [r] = await this.db.query<{ state: SimState }>('select state from sim_state where id = 1');
    return r ? r.state : null;
  }

  async save(s: SimState): Promise<void> {
    await this.db.save((tx) =>
      tx.query(
        `insert into sim_state (id, state) values (1, $1::text::jsonb)
         on conflict (id) do update set state = excluded.state, updated_at = now()`,
        [jsonParam(s)],
      ),
    );
  }
}
