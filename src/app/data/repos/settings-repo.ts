import { jsonParam } from '../convert';
import type { DatabaseLike } from '../database';

/** Small key → JSON value store (table setting). */
export class SettingsRepo {
  constructor(private readonly db: DatabaseLike) {}

  async get<T>(key: string): Promise<T | null> {
    const [r] = await this.db.query<{ value: T }>('select value from setting where key = $1', [key]);
    return r ? r.value : null;
  }

  async set(key: string, value: unknown): Promise<void> {
    await this.db.save((tx) =>
      tx.query(
        `insert into setting (key, value) values ($1, $2::text::jsonb)
         on conflict (key) do update set value = excluded.value, updated_at = now()`,
        [key, jsonParam(value)],
      ),
    );
  }

  async delete(key: string): Promise<void> {
    await this.db.save((tx) => tx.query('delete from setting where key = $1', [key]));
  }
}
