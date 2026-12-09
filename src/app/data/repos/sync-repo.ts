import { retentionFloorCursor } from '../../sync/mailbox-cursor';
import { type Digest, DIGEST_TABLES, type Handover, type HaveVector, type RegisterPayload, type SyncEvent, type SyncKind } from '../../sync/sync-types';
import { isUuid, jsonParam, toIsoTimestamp } from '../convert';
import type { DatabaseLike, Tx } from '../database';
import { SYNC_NOTIFY_CHANNEL } from '../migrations';
import type { CompanyEnvironment } from '../models';
import {
  type ApplyResult,
  CLOCK_AHEAD_MS,
  HLC,
  LOCAL_ONLY,
  ROW_KINDS,
  type RemoteEvent,
  type RowKind,
  advanceCoverage,
  applyEvents,
  replacedRegisters,
  withApplying,
} from './sync-apply';

export type { ApplyResult, RemoteConflict, RemoteEvent, SyncConflictReason } from './sync-apply';

/**
 * The `setting` (a JSON array of uuids) with every register id this device used before: turning sync off adds the
 * current one, in the same transaction. It outlives sync_state (a restore keeps it too, see rememberFormerRegisters),
 * so after turning sync on again this register skips its old id's bundles, never replays its events, and (with the
 * former id's key) announces that it replaces it.
 */
export const FORMER_REGISTERS_SETTING = 'sync.former_registers';

export { PV_PENDING_SETTING } from './sync-settings';

/** This register while sync is on. */
export interface SyncState {
  registerId: string;
  registerName: string;
  /** Own events up to this seq are in the mailbox. */
  lastPushedSeq: number;
  /** Where the next pull starts; migration 4 may have marked it `r:` (see mailbox-cursor.ts). */
  pullCursor: string | null;
  /** ISO timestamp of the last completed pull. */
  lastSyncAt: string | null;
  /**
   * The mailbox no longer holds everything after the cursor (410 cursor_expired): until another register's snapshot
   * resyncs this one, cycles push but do not pull, and Cajas says so.
   */
  resyncNeeded: boolean;
}

/** A register of the group, as its latest `register` event announced it. */
export interface SyncRegister {
  registerId: string;
  name: string;
  puntoVenta: number | null;
  updatedAt: string;
  /** This register. */
  self: boolean;
  /**
   * ISO time this register last heard from it (SyncRepo.markSeen): the server time of its latest bundle pulled (or,
   * live, its latest message). Null until then, and always for this register, which markSeen never marks.
   */
  lastSeenAt: string | null;
}

/**
 * What a register holds, read in one transaction (SyncRepo.snapshot): the coverage vector it reflects, its pull cursor
 * (as stored: a mark of migration 4's included), the latest `register` event of each register, and the events that
 * rebuild every synced row (SNAPSHOT_EVENTS). This register's own events come without `sig`: signSnapshot adds it.
 */
export interface Snapshot {
  /** The register that read it (lowercase). */
  from: string;
  vector: HaveVector;
  cursor: string | null;
  registerEvents: RemoteEvent[];
  rows: RemoteEvent[];
}

/** Which existing rows turning sync on logs: not the default client; only own invoices of the log's environment. */
const CAPTURED: Record<RowKind, string> = {
  product: '',
  client: 'where not t.is_default',
  invoice: 'where t.synced_from is null and t.environment = env',
};

/**
 * A product's or client's stored column clocks (row `t`), when they can travel: an object of HLCs none later than the
 * row's own clock (a receiver refuses anything else). Otherwise NULL, and turning sync on stamps every column afresh.
 */
const STORED_CLOCKS = `           case when jsonb_typeof(t.sync_clocks) = 'object' and not exists (
                  select 1 from jsonb_each(t.sync_clocks) v
                   where jsonb_typeof(v.value) <> 'string' or not (v.value #>> '{}') ~ '${HLC.source}'
                      or (v.value #>> '{}') collate "C" > t.sync_hlc collate "C")
                then t.sync_clocks end as clocks`;

/** The latest `register` event of each register in the log ($1: the HLC pattern). */
const LATEST_REGISTER_EVENTS = `select distinct on (register_id) register_id::text as register_id, seq, hlc, kind, entity_id, payload, sig
  from sync_event where kind = 'register' and hlc ~ $1
 order by register_id, seq desc`;

/**
 * The divergence digest's lines (spec "Divergence check"; $1: the HLC pattern), one per synced row (a sync_hlc that is
 * a valid HLC, as snapshots and turning sync on require), each `<key>|<sync_hlc>`.
 * The key is the natural one wherever a natural-key merge can leave different local ids on two registers: a product's
 * code; an identified client's `<doc_tipo>:<doc_nro>` (by id when doc_tipo is 99, as they merge; never the default
 * client, which is local). An invoice keeps its id everywhere: the invoices of the log's AFIP environment, own and
 * copies. A copy of another environment (left from a sync in that environment, which turning sync off keeps) belongs to
 * no register of this group, so it would make every comparison read "different"; so would a copy from a register from
 * before signatures (an id that is no version 8 uuid), which no register can send until its device signs it again.
 */
const DIGEST_LINES = `select 'product' as kind, t.code || '|' || t.sync_hlc as line from product t where t.sync_hlc ~ $1
  union all
  select 'client', case when t.doc_tipo <> 99 then t.doc_tipo::text || ':' || t.doc_nro else t.id::text end || '|' || t.sync_hlc
    from client t where t.sync_hlc ~ $1 and not t.is_default
  union all
  select 'invoice', t.id::text || '|' || t.sync_hlc
    from invoice t cross join sync_state s where t.sync_hlc ~ $1 and t.environment = s.environment
     and (t.synced_from is null or substr(t.synced_from::text, 15, 1) = '8')`;

/** Per table, the lowercase hex SHA-256 of its lines joined with '\n' in collation "C" order ('' without lines). */
const DIGEST = `select k.kind,
       encode(sha256(convert_to(coalesce(string_agg(l.line, E'\\n' order by l.line collate "C"), ''), 'UTF8')), 'hex') as hash
  from (values ('product'), ('client'), ('invoice')) k(kind) left join (${DIGEST_LINES}) l on l.kind = k.kind
 group by k.kind`;

/** How turning sync on logs one row of `kind`: with its column clocks (products, clients) or row-level (invoices). */
function captureRow(kind: RowKind): string {
  if (kind === 'invoice') {
    return `    insert into sync_event (register_id, seq, hlc, kind, entity_id, payload) values (rid, n, r.hlc, '${kind}', r.id, r.payload);
    if not r.stamped then
      update ${kind} set sync_hlc = r.hlc where id = r.id;
    end if;`;
  }
  return `    if r.stamped and r.clocks is not null then
      clocks := r.clocks;
    else
      select coalesce(jsonb_object_agg(c, r.hlc), '{}'::jsonb) into clocks from jsonb_object_keys(r.payload - 'id') c;
      update ${kind} set sync_hlc = r.hlc, sync_clocks = clocks where id = r.id;
    end if;
    insert into sync_event (register_id, seq, hlc, kind, entity_id, payload)
      values (rid, n, r.hlc, '${kind}', r.id, r.payload || jsonb_build_object('clocks', clocks));`;
}

/**
 * Turning sync on logs every existing row once, in the order the other registers can apply them: a credit note
 * after the invoice it credits. A row keeps the clock it already carries (the write it last took part in, from an
 * earlier group or another register), and a product or client its column clocks (STORED_CLOCKS): an older copy must
 * lose against newer writes, never overwrite them. A row without one (or with a malformed one) is stamped from its
 * updated_at (`<ms>.000000.<this register>`); a product or client without valid column clocks gets every column at
 * its captured clock. A product's or client's event carries its column clocks (`clocks`). Then the clock moves past
 * every stamp, so the next local write is later. Runs with facturador.applying on, so stamping logs nothing more.
 */
const CAPTURE_EXISTING_ROWS = `do $$
declare
  r record;
  rid uuid;
  env text;
  newest text := '';
  n bigint;
  clocks jsonb;
begin
  select register_id, environment into rid, env from sync_state;
  select coalesce(max(seq), 0) into n from sync_event where register_id = rid;
${ROW_KINDS.map(
  (k) => `  for r in
    select t.id, coalesce(t.sync_hlc ~ '${HLC.source}', false) as stamped,
           case when t.sync_hlc ~ '${HLC.source}' then t.sync_hlc
                else lpad(floor(extract(epoch from t.updated_at) * 1000)::bigint::text, 15, '0') || '.000000.' || rid::text
           end as hlc,
           to_jsonb(t) - '{${LOCAL_ONLY[k].join(',')}}'::text[] as payload${k === 'invoice' ? '' : `,
${STORED_CLOCKS}`}
      from ${k} t
     ${CAPTURED[k]}
     order by ${k === 'invoice' ? '(t.associated_invoice_id is not null), ' : ''}t.created_at, t.id
  loop
    n := n + 1;
${captureRow(k)}
    if r.hlc collate "C" > newest collate "C" then
      newest := r.hlc;
    end if;
  end loop;`,
).join('\n')}
  if newest <> '' then
    perform sync_observe_hlc(newest);
  end if;
end
$$`;

/**
 * Of the events in the CTE `log`, those that rebuild its rows: an invoice's as `newestInvoice` picks it, and for a product
 * or client, per column, the event that carries that column's greatest clock (its `clocks` entry, else the event's hlc).
 * Applying those column by column gives each column its newest value, which the newest event alone would not when two
 * registers edited different columns concurrently. On a tie the latest event wins: it carries the whole row, so one
 * event usually covers every column. Events the applier refuses as malformed (`clocks` not an object of HLCs within the
 * event, a `price_base` that is neither an HLC nor null; sync-apply.ts) never compete for a column. Ordered as they can
 * apply: products, clients, then invoices, a credit note after the invoice it credits. `hlc` is the HLC pattern's parameter.
 */
const newestEvents = (log: string, newestInvoice: string, hlc: string): string => `
with log as (${log}),
newest_invoice as (${newestInvoice}),
well_formed as (
  select * from log o
   where o.kind in ('product', 'client')
     and (not o.payload ? 'clocks' or (jsonb_typeof(o.payload -> 'clocks') = 'object' and not exists (
           select 1 from jsonb_each(o.payload -> 'clocks') v
            where jsonb_typeof(v.value) <> 'string' or not (v.value #>> '{}') ~ ${hlc}
               or (v.value #>> '{}') collate "C" > o.hlc collate "C")))
     and (not o.payload ? 'price_base' or jsonb_typeof(o.payload -> 'price_base') = 'null'
          or (jsonb_typeof(o.payload -> 'price_base') = 'string' and (o.payload ->> 'price_base') ~ ${hlc}))
),
newest_column as (
  select distinct on (o.kind, o.entity_id, c.col) o.register_id, o.seq
    from well_formed o, jsonb_object_keys(o.payload - 'id' - 'clocks' - 'price_base') c(col)
   order by o.kind, o.entity_id, c.col, coalesce(o.payload -> 'clocks' ->> c.col, o.hlc) collate "C" desc,
            o.hlc collate "C" desc, o.register_id, o.seq desc
)
select register_id::text as register_id, seq, hlc, kind, entity_id, payload, sig from log
 where (register_id, seq) in (select register_id, seq from newest_invoice union select register_id, seq from newest_column)
 order by array_position(array['product', 'client', 'invoice'], kind), (payload ->> 'associated_invoice_id') is not null,
          hlc collate "C", register_id, seq`;

/**
 * What a restore replays ($1: this device's register ids, $2: the HLC pattern): the newest of the other registers'
 * events. An invoice's is the newest of those not refused as someone else's, and at the same clock the one of a
 * register that was not replaced (its successor sent the invoice again).
 */
const NEWEST_OTHER_EVENTS = newestEvents(
  `select * from sync_event
    where register_id <> all($1::uuid[]) and kind <> 'register' and hlc ~ $2 and refused is distinct from 'not_owner'`,
  `select distinct on (o.entity_id) o.register_id, o.seq from log o
     left join (select distinct h ->> 'id' as id from sync_event r,
                  jsonb_array_elements(case jsonb_typeof(r.payload -> 'replaces') when 'array' then r.payload -> 'replaces' else '[]' end) h
                 where r.kind = 'register') replaced on replaced.id = o.register_id::text
    where o.kind = 'invoice'
    order by o.entity_id, o.hlc collate "C" desc, (replaced.id is not null), o.seq desc`,
  '$2',
);

/**
 * The events a snapshot carries ($1: the HLC pattern; spec "Snapshots carry signed events"): of every register's applied
 * events, the newest. An invoice's is its owner's, and only for the log's AFIP environment: a copy of another one, left
 * from a sync there, belongs to no register of this group.
 */
const SNAPSHOT_EVENTS = newestEvents(
  `select * from sync_event where kind <> 'register' and hlc ~ $1 and refused is null`,
  `select distinct on (o.entity_id) o.register_id, o.seq
     from log o join invoice i on i.id = o.entity_id cross join sync_state s
    where o.kind = 'invoice' and i.environment = s.environment and o.register_id = coalesce(i.synced_from, s.register_id)
    order by o.entity_id, o.hlc collate "C" desc, o.seq desc`,
  '$1',
);

/**
 * The register sync turns on as: its id (registerIdOf its key; only a spec goes without one, with an id that cannot sign)
 * and the handovers of the ids this device used before.
 */
export interface RegisterAs {
  registerId?: string;
  replaces?: Handover[];
}

interface Queryable {
  query<T>(sql: string, params?: unknown[]): Promise<T[]>;
}

interface StateRow {
  register_id: string;
  register_name: string;
  last_pushed_seq: number | bigint;
  pull_cursor: string | null;
  last_sync_at: Date | string | null;
  resync_needed: boolean;
}

interface EventRow {
  seq: number | bigint;
  hlc: string;
  kind: SyncKind;
  entity_id: string;
  payload: Record<string, unknown>;
  sig: string | null;
}

async function readState(db: Queryable): Promise<SyncState | null> {
  const [r] = await db.query<StateRow>(
    'select register_id, register_name, last_pushed_seq, pull_cursor, last_sync_at, resync_needed from sync_state',
  );
  if (!r) return null;
  return {
    registerId: r.register_id,
    registerName: r.register_name,
    lastPushedSeq: Number(r.last_pushed_seq),
    pullCursor: r.pull_cursor,
    lastSyncAt: r.last_sync_at === null ? null : toIsoTimestamp(r.last_sync_at),
    resyncNeeded: r.resync_needed,
  };
}

/**
 * Appends this register's `register` event and keeps its own sync_register row in step. The event carries the handovers
 * of the registers it replaces, every time (`replaces`, else those of its last announcement), so the other registers
 * drop them from their lists whichever announcement they get. It notifies SYNC_NOTIFY_CHANNEL like the trigger does for
 * every other own event, so the live link pushes it at once.
 */
async function appendRegister(tx: Tx, registerId: string, name: string, puntoVenta: number | null, replaces?: Handover[]): Promise<void> {
  const [{ hlc }] = await tx.query<{ hlc: string }>('select sync_next_hlc() as hlc');
  const [last] = await tx.query<{ replaces: Handover[] | null }>(
    `select payload -> 'replaces' as replaces from sync_event where register_id = $1 and kind = 'register' order by seq desc limit 1`,
    [registerId],
  );
  const proven = replaces ?? last?.replaces ?? [];
  const payload: RegisterPayload = proven.length ? { name, puntoVenta, replaces: proven } : { name, puntoVenta };
  await tx.query(
    `insert into sync_event (register_id, seq, hlc, kind, entity_id, payload)
     select $1::uuid, coalesce(max(seq), 0) + 1, $2, 'register', $1::uuid, $3::text::jsonb
       from sync_event where register_id = $1::uuid`,
    [registerId, hlc, jsonParam(payload)],
  );
  await tx.query(
    `insert into sync_register (register_id, name, punto_venta, hlc) values ($1, $2, $3, $4)
     on conflict (register_id) do update set
       name = excluded.name, punto_venta = excluded.punto_venta, hlc = excluded.hlc, updated_at = now()`,
    [registerId, name, puntoVenta, hlc],
  );
  await tx.query('select pg_notify($1, $2)', [SYNC_NOTIFY_CHANNEL, registerId]);
}

/** This device's former register ids, oldest first; anything in the setting that is not a uuid is ignored. */
async function readFormer(db: Queryable): Promise<string[]> {
  const [r] = await db.query<{ value: unknown }>('select value from setting where key = $1', [FORMER_REGISTERS_SETTING]);
  const value = r?.value;
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((id): id is string => typeof id === 'string' && isUuid(id)).map((id) => id.toLowerCase()))];
}

/** Adds ids to this device's former register ids (kept in order, each once). */
async function addFormer(tx: Tx, ids: readonly string[]): Promise<void> {
  const known = await readFormer(tx);
  const all = [...new Set([...known, ...ids.filter(isUuid).map((id) => id.toLowerCase())])];
  if (all.length === known.length) return;
  await tx.query(
    `insert into setting (key, value) values ($1, $2::text::jsonb)
     on conflict (key) do update set value = excluded.value, updated_at = now()`,
    [FORMER_REGISTERS_SETTING, jsonParam(all)],
  );
}

/** The register ids whose events are this device's own: the current one and the former ones. */
async function ownIds(db: Queryable, current: string): Promise<string[]> {
  return [current.toLowerCase(), ...(await readFormer(db))];
}

/** True unless `asRegister` is given and names another register than this one (`state`). */
function isRegister(state: SyncState, asRegister: string | undefined): boolean {
  return asRegister === undefined || asRegister.toLowerCase() === state.registerId.toLowerCase();
}

/**
 * Raises each register's covered_seq to the vector's seq when greater, then advances it over the events recorded past
 * it; held_seq stays. Skips this register's current and former ids, those in `skip`, and entries that are not a uuid
 * with a non-negative integer.
 */
async function raise(tx: Tx, state: SyncState, vector: HaveVector, skip: readonly string[] = []): Promise<void> {
  const own = [...(await ownIds(tx, state.registerId)), ...skip.map((id) => id.toLowerCase())];
  for (const [id, seq] of Object.entries(vector)) {
    const registerId = id.toLowerCase();
    if (!isUuid(registerId) || own.includes(registerId) || !Number.isSafeInteger(seq) || seq < 0) continue;
    await tx.query(
      `insert into sync_coverage (register_id, covered_seq) values ($1, $2)
       on conflict (register_id) do update set covered_seq = greatest(sync_coverage.covered_seq, excluded.covered_seq)`,
      [registerId, seq],
    );
    await advanceCoverage(tx, registerId);
  }
}

function toEvent(r: EventRow): SyncEvent {
  const e: SyncEvent = { seq: Number(r.seq), hlc: r.hlc, kind: r.kind, entityId: r.entity_id, payload: r.payload };
  return r.sig === null ? e : { ...e, sig: r.sig };
}

/** SyncRepo.enable, inside the caller's transaction, with sync off. */
async function turnOn(tx: Tx, name: string, puntoVenta: number | null, environment: CompanyEnvironment, as: RegisterAs): Promise<SyncState> {
  await withApplying(tx, async () => {
    const [{ register_id }] = await tx.query<{ register_id: string }>(
      `insert into sync_state (register_id, register_name, environment) values (coalesce($3::uuid, gen_random_uuid()), $1, $2)
       returning register_id`,
      [name, environment, as.registerId ?? null],
    );
    await appendRegister(tx, register_id, name, puntoVenta, as.replaces);
    await tx.query(CAPTURE_EXISTING_ROWS);
  });
  const state = await readState(tx);
  if (!state) throw new Error('Sync did not turn on');
  return state;
}

/** SyncRepo.disable, inside the caller's transaction. */
async function turnOff(tx: Tx): Promise<boolean> {
  const state = await readState(tx);
  if (state) await addFormer(tx, [state.registerId]);
  await tx.query('delete from sync_event');
  await tx.query('delete from sync_register');
  await tx.query('delete from sync_coverage');
  await tx.query('delete from sync_quarantine');
  await tx.query('delete from sync_state');
  return state !== null;
}

const nothingApplied = (skipped = 0): ApplyResult => ({ applied: 0, skipped, conflicts: [], quarantined: 0 });

/**
 * The quarantined events (`q`) releaseQuarantine takes ($1: the latest due time, the 15-digit ms prefix of an HLC, so
 * text order is time order and a malformed row never breaks a cast): due, and not behind an earlier event of their
 * register that is still too far ahead (it must apply first).
 */
const DUE_IN_QUARANTINE = `left(q.hlc, 15) collate "C" <= $1 collate "C"
   and not exists (select 1 from sync_quarantine w
                    where w.register_id = q.register_id and w.seq < q.seq and left(w.hlc, 15) collate "C" > $1 collate "C")`;

/**
 * have() (`covered_seq`) or held() (`held_seq`): this register's own highest seq (its log has no gaps), then that
 * column of every other register in sync_coverage. Empty while sync is off.
 */
async function readVector(db: Queryable, column: 'covered_seq' | 'held_seq'): Promise<HaveVector> {
  const rows = await db.query<{ register_id: string; seq: number | bigint }>(
    `select s.register_id::text as register_id,
            coalesce((select max(e.seq) from sync_event e where e.register_id = s.register_id), 0) as seq
       from sync_state s
     union all
     select c.register_id::text, c.${column} from sync_coverage c join sync_state s on c.register_id <> s.register_id`,
  );
  return Object.fromEntries(rows.map((r) => [r.register_id, Number(r.seq)]));
}

/**
 * The multi-register sync's local log (spec "Local log"). Triggers (migration 2) append this register's changes
 * to sync_event; this repository turns sync on, hands out what is not pushed yet, and applies the other registers'
 * events with last-writer-wins on the hybrid logical clock (sync-apply.ts).
 */
export class SyncRepo {
  constructor(private readonly db: DatabaseLike) {}

  /** Null while sync is off. */
  async state(): Promise<SyncState | null> {
    return readState(this.db);
  }

  /** The register ids this device used before turning sync off (FORMER_REGISTERS_SETTING), oldest first. */
  async formerRegisterIds(): Promise<string[]> {
    return readFormer(this.db);
  }

  /**
   * Call inside a backup restore's transaction, after the restored `setting` rows are in, with the former register
   * ids read before: they belong to this device, not to the backup, so the restore keeps them (and adds the backup's).
   */
  async rememberFormerRegisters(ids: readonly string[]): Promise<void> {
    await this.db.save((tx) => addFormer(tx, ids));
  }

  /**
   * Call inside a backup restore's transaction, after migrate(), with the pull cursor read before the restore: a restore
   * replaces no sync table, so the cursor migration 4 just marked (r:C) goes back to what it was, a mark a real update
   * left included. Nothing while sync is off.
   */
  async keepPullCursor(cursor: string | null): Promise<void> {
    await this.db.save((tx) => tx.query('update sync_state set pull_cursor = $1', [cursor]));
  }

  /**
   * Turns sync on in one transaction: a new register id, its `register` event, then one event per existing product,
   * non-default client and own invoice of `environment` (the AFIP environment of the mailbox, which the log keeps to:
   * the trigger skips other environments' invoices too), each with the clock it already carries
   * (CAPTURE_EXISTING_ROWS). `puntoVenta` is null for a register that joined by pairing and has not chosen one yet: it
   * is announced as null, and the other registers list it without one. `as` is the register it turns on as. When sync is
   * already on, returns the state and changes nothing.
   */
  async enable(registerName: string, puntoVenta: number | null, environment: CompanyEnvironment, as: RegisterAs = {}): Promise<SyncState> {
    return this.db.save(async (tx) => (await readState(tx)) ?? turnOn(tx, registerName, puntoVenta, environment, as));
  }

  /**
   * Gives register `asRegister` another id without leaving its group (spec "Registers from before this"): turns sync off
   * and on again in one transaction, with the name, punto de venta and AFIP environment it had. Its products, clients
   * and own invoices are logged again with the clocks they carry, and it pulls the mailbox from the start. Null, writing
   * nothing, when sync is off or `asRegister` is no longer this register.
   */
  async reissue(as: Required<RegisterAs>, asRegister: string): Promise<SyncState | null> {
    return this.db.save(async (tx) => {
      const state = await readState(tx);
      if (!state || !isRegister(state, asRegister)) return null;
      const [was] = await tx.query<{ environment: CompanyEnvironment; punto_venta: number | null }>(
        'select s.environment, r.punto_venta from sync_state s left join sync_register r on r.register_id = s.register_id',
      );
      await turnOff(tx);
      return turnOn(tx, state.registerName, was.punto_venta, was.environment, as);
    });
  }

  /**
   * Turns sync off in one transaction: adds this register's id to FORMER_REGISTERS_SETTING, then deletes the log (this
   * register's events and the other registers'), the group's registers, the coverage, the quarantine and sync_state.
   * Rows keep their sync_hlc and invoice copies their synced_from, so turning sync on again captures each row with the
   * clock it carries. False when sync was already off.
   */
  async disable(): Promise<boolean> {
    return this.db.save(turnOff);
  }

  /**
   * Announces this register's name and punto de venta: appends a `register` event and renames sync_state, only
   * when they differ from what was last announced (null: none chosen yet). False when nothing changed or sync is off,
   * or when `asRegister` (the register a cycle started as) is no longer this register.
   */
  async announce(name: string, puntoVenta: number | null, asRegister?: string): Promise<boolean> {
    return this.db.save(async (tx) => {
      const state = await readState(tx);
      if (!state || !isRegister(state, asRegister)) return false;
      const [self] = await tx.query<{ name: string; punto_venta: number | null }>(
        'select name, punto_venta from sync_register where register_id = $1',
        [state.registerId],
      );
      if (self && self.name === name && self.punto_venta === puntoVenta) return false;
      await appendRegister(tx, state.registerId, name, puntoVenta);
      await tx.query('update sync_state set register_name = $1', [name]);
      return true;
    });
  }

  /**
   * The oldest own events not pushed yet, at most `limit`, in seq order; null when there are none, or when
   * `asRegister` (the register a cycle started as) is no longer this register.
   */
  async pending(limit = 500, asRegister?: string): Promise<{ fromSeq: number; toSeq: number; events: SyncEvent[] } | null> {
    const rows = await this.db.query<EventRow>(
      `select e.seq, e.hlc, e.kind, e.entity_id, e.payload, e.sig
         from sync_event e join sync_state s on e.register_id = s.register_id
        where e.seq > s.last_pushed_seq and ($2::uuid is null or s.register_id = $2::uuid)
        order by e.seq limit $1`,
      [limit, asRegister ?? null],
    );
    if (rows.length === 0) return null;
    const events = rows.map(toEvent);
    return { fromSeq: events[0].seq, toSeq: events[events.length - 1].seq, events };
  }

  /**
   * Register `registerId`'s own events up to `toSeq` are in the mailbox. Never moves back. False, writing nothing,
   * when sync was turned off or on again as another register since (a cycle still in flight must not mark the new
   * register's events).
   */
  async markPushed(registerId: string, toSeq: number): Promise<boolean> {
    const updated = await this.db.save((tx) =>
      tx.query(
        `update sync_state set last_pushed_seq = greatest(last_pushed_seq, $2::bigint)
          where register_id = $1::uuid returning register_id`,
        [registerId, toSeq],
      ),
    );
    return updated.length > 0;
  }

  /**
   * Applies a run of another register's events in one transaction (see applyEvents, mode `record`): one savepoint
   * per event, a failing one is rolled back, kept as seen and returned as a conflict while the rest of the page
   * applies, and an already-known event is skipped, so applying the same events again changes nothing.
   *
   * Conflict reasons (SyncConflictReason): `same_punto_venta` (an invoice of this register's own punto de venta),
   * `duplicate_key` (e.g. a product code another local product holds), `missing_reference` (e.g. a credit note
   * whose invoice is unknown here), `not_owner` (an invoice of another register's), `invalid_row`, `invalid_event`
   * (malformed, column clocks included), `apply_failed`.
   * `price_overwritten` is not a refusal: the event applied, and its `price` says which concurrent price lost.
   *
   * An event stamped more than CLOCK_AHEAD_MS ahead of local time, or behind an earlier event of its register that
   * waits, is not recorded nor applied: it waits in sync_quarantine (counted in `quarantined`) until
   * releaseQuarantine. The register's coverage then advances.
   *
   * `asRegister` is the register a cycle started as: when sync was turned on again since, as another register, nothing
   * is applied (that cycle's group key and cursor belong to the earlier register).
   */
  async applyRemote(registerId: string, events: SyncEvent[], ownPuntoVenta: number, asRegister?: string): Promise<ApplyResult> {
    if (!isUuid(registerId)) throw new Error(`Not a register id: ${registerId}`);
    return this.db.save(async (tx) => {
      const state = await readState(tx);
      if (!state) throw new Error('Sync is off: there is no log to apply events to');
      // This register's own events, under its current id or one it used before turning sync off and on again.
      if (!isRegister(state, asRegister) || (await ownIds(tx, state.registerId)).includes(registerId.toLowerCase())) {
        return nothingApplied(events.length);
      }
      return applyEvents(
        tx,
        events.map((event) => ({ registerId, event })),
        ownPuntoVenta,
        'record',
      );
    });
  }

  /**
   * Call inside a backup restore's transaction, once the restored rows are in. Raises the clock past every restored
   * sync_hlc (the backup may come from a register whose clock ran ahead), then writes again, last writer wins, the
   * newest recorded events of each row from the other registers (NEWEST_OTHER_EVENTS: per column for products and
   * clients), so the rows they created or changed since the backup come back. This register's own events are not
   * replayed, under its current id or a former one of this device: restoring is how it goes back to the backup.
   * Records nothing. Null while sync is off.
   */
  async reapplyAfterRestore(): Promise<ApplyResult | null> {
    return this.db.save(async (tx) => {
      const state = await readState(tx);
      if (!state) return null;
      const [restored] = await tx.query<{ hlc: string | null }>(
        `select max(h collate "C") as hlc from (
           select sync_hlc as h from product union all select sync_hlc from client union all select sync_hlc from invoice
         ) restored_rows where h ~ $1`,
        [HLC.source],
      );
      if (restored?.hlc) await tx.query('select sync_observe_hlc($1)', [restored.hlc]);
      const newest = await tx.query<EventRow & { register_id: string }>(NEWEST_OTHER_EVENTS, [
        await ownIds(tx, state.registerId),
        HLC.source,
      ]);
      const [own] = await tx.query<{ pv: number | null }>(
        `select coalesce((select punto_venta from company where id = 1),
                         (select punto_venta from sync_register where register_id = $1)) as pv`,
        [state.registerId],
      );
      return applyEvents(
        tx,
        newest.map((r) => ({ registerId: r.register_id, event: toEvent(r) })),
        own?.pv ?? null,
        'replay',
      );
    });
  }

  /**
   * After a pulled page is applied: where register `registerId`'s next pull starts, and when this sync happened.
   * False, writing nothing, when sync was turned off or on again as another register since.
   */
  async setCursor(registerId: string, cursor: string | null, syncedAt: Date): Promise<boolean> {
    const updated = await this.db.save((tx) =>
      tx.query(
        'update sync_state set pull_cursor = $2, last_sync_at = $3 where register_id = $1::uuid returning register_id',
        [registerId, cursor, syncedAt.toISOString()],
      ),
    );
    return updated.length > 0;
  }

  /**
   * Marks (or clears) that register `registerId` needs a resync. Keyed like setCursor: false, writing nothing, when
   * sync was turned off or on again as another register since.
   */
  async setResyncNeeded(registerId: string, on: boolean): Promise<boolean> {
    const updated = await this.db.save((tx) =>
      tx.query('update sync_state set resync_needed = $2 where register_id = $1::uuid returning register_id', [registerId, on]),
    );
    return updated.length > 0;
  }

  /**
   * The mailbox answered 410 `cursor_expired` (spec "Expired history is said, not silent"): in one save, marks that
   * register `registerId` needs a resync and moves its pull cursor to `floor` (the retention floor), so its cycles go
   * on pulling what the mailbox still holds while the note stays. Only a snapshot clears the mark (finishSnapshot,
   * which then takes the sender's cursor). Keyed like setCursor: false, writing nothing, when sync was turned off or on
   * again as another register since.
   */
  async markHistoryExpired(registerId: string, floor: string): Promise<boolean> {
    const updated = await this.db.save((tx) =>
      tx.query(
        'update sync_state set resync_needed = true, pull_cursor = $2 where register_id = $1::uuid returning register_id',
        [registerId, floor],
      ),
    );
    return updated.length > 0;
  }

  /** The group's registers, this one first; empty while sync is off. */
  async registers(): Promise<SyncRegister[]> {
    const rows = await this.db.query<{
      register_id: string;
      name: string;
      punto_venta: number | null;
      updated_at: Date | string;
      last_seen_at: Date | string | null;
      self: boolean;
    }>(
      `select r.register_id, r.name, r.punto_venta, r.updated_at, r.last_seen_at, r.register_id = s.register_id as self
         from sync_register r cross join sync_state s
        order by self desc, r.name, r.register_id`,
    );
    return rows.map((r) => ({
      registerId: r.register_id,
      name: r.name,
      puntoVenta: r.punto_venta,
      updatedAt: toIsoTimestamp(r.updated_at),
      self: r.self,
      lastSeenAt: r.last_seen_at === null ? null : toIsoTimestamp(r.last_seen_at),
    }));
  }

  /**
   * What this register has of each register's log (spec "What a register has"): its own highest seq, and for every
   * other register the highest seq below which nothing is missing, or the mark a snapshot raised it to, whichever is
   * greater (sync_coverage.covered_seq). Empty while sync is off.
   */
  async have(): Promise<HaveVector> {
    return readVector(this.db, 'covered_seq');
  }

  /**
   * What this register can relay: like have(), but for other registers the end of the contiguous run of their events
   * it stores from seq 1 (sync_coverage.held_seq), which a snapshot's vector never raises. Its own entry is its highest seq.
   */
  async held(): Promise<HaveVector> {
    return readVector(this.db, 'held_seq');
  }

  /**
   * After a snapshot: raises each register's covered_seq to the vector's seq when greater (held_seq stays: it counts the
   * events from seq 1), then advances it over the events recorded past it. Skips this register's current and
   * former ids, and entries that are not a uuid with a non-negative integer. False, writing nothing, when sync is off
   * or `asRegister` is no longer this register.
   */
  async raiseCoverage(vector: HaveVector, asRegister?: string): Promise<boolean> {
    return this.db.save(async (tx) => {
      const state = await readState(tx);
      if (!state || !isRegister(state, asRegister)) return false;
      await raise(tx, state, vector);
      return true;
    });
  }

  /**
   * Spec "Compacted pairing transfer", "Snapshots at a fixed vector", "Snapshots carry signed events": what this register
   * holds, read in one transaction (Snapshot). Throws while sync is off.
   */
  async snapshot(): Promise<Snapshot> {
    return this.db.save(async (tx) => {
      const state = await readState(tx);
      if (!state) throw new Error('Sync is off: there is no log to read a snapshot from');
      const read = async (sql: string): Promise<RemoteEvent[]> =>
        (await tx.query<EventRow & { register_id: string }>(sql, [HLC.source])).map((r) => ({ registerId: r.register_id, event: toEvent(r) }));
      return {
        from: state.registerId.toLowerCase(),
        vector: await readVector(tx, 'covered_seq'),
        cursor: state.pullCursor,
        registerEvents: await read(LATEST_REGISTER_EVENTS),
        rows: await read(SNAPSHOT_EVENTS),
      };
    });
  }

  /**
   * Applies a part of another register's snapshot in one transaction, its `register` events first, as applyRemote would
   * (recorded with their proofs, so this register can pass them on) but reporting no `price_overwritten`. One stamped too
   * far ahead waits in sync_quarantine. This device's own ids (the current one and the former ones) bring back only their
   * products and clients, recording nothing: what this register's own invoices and announcements say, it knows better.
   * Nothing is applied when `asRegister` is no longer this register; throws while sync is off.
   */
  async applySnapshot(
    part: { registerEvents: RemoteEvent[]; rows: RemoteEvent[] },
    ownPuntoVenta: number | null,
    asRegister?: string,
  ): Promise<ApplyResult> {
    return this.db.save(async (tx) => {
      const state = await readState(tx);
      if (!state) throw new Error('Sync is off: there is no log to apply a snapshot to');
      const total = part.registerEvents.length + part.rows.length;
      if (!isRegister(state, asRegister)) return nothingApplied(total);
      const own = await ownIds(tx, state.registerId);
      const items = [
        ...part.registerEvents.filter((r) => r.event?.kind === 'register'),
        ...part.rows.filter((r) => r.event?.kind !== 'register'),
      ]
        .filter((r) => typeof r.registerId === 'string' && isUuid(r.registerId))
        .map((r) => ({ registerId: r.registerId.toLowerCase(), event: r.event }));
      const others = items.filter((r) => !own.includes(r.registerId));
      const mine = items.filter((r) => own.includes(r.registerId) && (r.event?.kind === 'product' || r.event?.kind === 'client'));
      const theirs = await applyEvents(tx, others, ownPuntoVenta, 'record', { quiet: true });
      const back = await applyEvents(tx, mine, ownPuntoVenta, 'replay');
      return {
        applied: theirs.applied + back.applied,
        skipped: total - others.length - mine.length + theirs.skipped + back.skipped,
        conflicts: [...theirs.conflicts, ...back.conflicts],
        quarantined: theirs.quarantined,
      };
    });
  }

  /**
   * Ends applying another register's snapshot, in one transaction: raises the coverage to its vector (covered_seq
   * only: held() counts the events from seq 1, and a snapshot brings the newest ones), except for the registers with
   * events waiting in sync_quarantine (their later events must still come); when this register's pull cursor was null or
   * it needed a resync, takes the sender's cursor as it is (a mark of migration 4's included: pullStart resolves it at
   * the next pull), or the retention floor of `opts.now` (default: now) when the sender had none (this register now holds
   * all the mailbox could still give it); then clears resync_needed. This register's own events are untouched: the unsent
   * ones stay pending. False, writing nothing, when sync is off or `asRegister` is no longer this register.
   */
  async finishSnapshot(vector: HaveVector, cursor: string | null, asRegister?: string, opts: { now?: Date } = {}): Promise<boolean> {
    return this.db.save(async (tx) => {
      const state = await readState(tx);
      if (!state || !isRegister(state, asRegister)) return false;
      const waiting = await tx.query<{ register_id: string }>('select distinct register_id::text as register_id from sync_quarantine');
      await raise(tx, state, vector, waiting.map((r) => r.register_id));
      if (state.pullCursor === null || state.resyncNeeded) {
        await tx.query('update sync_state set pull_cursor = $1', [cursor ?? retentionFloorCursor(opts.now ?? new Date())]);
      }
      await tx.query('update sync_state set resync_needed = false');
      return true;
    });
  }

  /**
   * Spec "Clocks that run ahead": in one transaction, takes out of sync_quarantine every event now within
   * CLOCK_AHEAD_MS of `now` (except those behind an earlier event of their register that is still too far ahead) and
   * applies them in record mode, in (register, seq) order, as applyRemote would. Nothing when sync is off or
   * `asRegister` is no longer this register. With nothing due it opens no transaction (a cycle runs it every time).
   */
  async releaseQuarantine(ownPuntoVenta: number | null, now = new Date(), asRegister?: string): Promise<ApplyResult> {
    const latest = String(now.getTime() + CLOCK_AHEAD_MS).padStart(15, '0');
    const [any] = await this.db.query(`select 1 from sync_quarantine q where ${DUE_IN_QUARANTINE} limit 1`, [latest]);
    if (!any) return nothingApplied();
    return this.db.save(async (tx) => {
      const state = await readState(tx);
      if (!state || !isRegister(state, asRegister)) return nothingApplied();
      const due = await tx.query<EventRow & { register_id: string }>(
        `with due as (
           delete from sync_quarantine q where ${DUE_IN_QUARANTINE}
           returning register_id, seq, hlc, kind, entity_id, payload, sig)
         select register_id::text as register_id, seq, hlc, kind, entity_id, payload, sig from due order by register_id, seq`,
        [latest],
      );
      if (due.length === 0) return nothingApplied();
      return applyEvents(
        tx,
        due.map((r) => ({ registerId: r.register_id, event: toEvent(r) })),
        ownPuntoVenta,
        'record',
        { now },
      );
    });
  }

  /**
   * The register ids a recorded announcement replaced (`replaces`: a register's ids before it turned sync off and on
   * again), this device's own former ids included, lowercase and in order. No register writes under them any more: the
   * live mesh leaves them out of the divergence check's coverage and of what it streams and wants.
   */
  async replacedRegisters(): Promise<string[]> {
    return [...new Set([...(await replacedRegisters(this.db)), ...(await readFormer(this.db))])].sort();
  }

  /** The registers with events waiting in sync_quarantine (their clock runs ahead), lowercase ids in order. */
  async clockAheadRegisters(): Promise<string[]> {
    const rows = await this.db.query<{ register_id: string }>(
      'select distinct register_id::text as register_id from sync_quarantine order by register_id',
    );
    return rows.map((r) => r.register_id);
  }

  /**
   * This register heard from register `registerId` at `at`: its lastSeenAt becomes `at` when later (a register not
   * announced yet has no row, so nothing is written; this register itself is never marked). False, writing nothing,
   * when sync is off or `asRegister` (the register a cycle or live link started as) is no longer this register, like
   * announce.
   */
  async markSeen(registerId: string, at: Date, asRegister?: string): Promise<boolean> {
    if (!isUuid(registerId)) throw new Error(`Not a register id: ${registerId}`);
    return this.db.save(async (tx) => {
      const state = await readState(tx);
      if (!state || !isRegister(state, asRegister)) return false;
      if (registerId.toLowerCase() === state.registerId.toLowerCase()) return true;
      await tx.query(
        'update sync_register set last_seen_at = greatest(last_seen_at, $2::timestamptz) where register_id = $1::uuid',
        [registerId, at.toISOString()],
      );
      return true;
    });
  }

  /**
   * Register `registerId`'s events from `afterSeq + 1`, at most `limit`, in seq order, stopping at the first seq this log
   * does not hold (the live exchange streams runs without gaps). Recorded events of another register count, a refused
   * one kept as seen included, like the held prefix (held()). Empty for an id that is not a uuid.
   */
  async eventsFrom(registerId: string, afterSeq: number, limit: number): Promise<SyncEvent[]> {
    if (!isUuid(registerId) || !Number.isSafeInteger(afterSeq) || afterSeq < 0 || !Number.isSafeInteger(limit) || limit < 1) return [];
    const rows = await this.db.query<EventRow>(
      `select seq, hlc, kind, entity_id, payload, sig from sync_event
        where register_id = $1::uuid and seq > $2::bigint and seq <= $2::bigint + $3::int
        order by seq`,
      [registerId, afterSeq, limit],
    );
    const events: SyncEvent[] = [];
    for (const r of rows) {
      const e = toEvent(r);
      if (e.seq !== afterSeq + 1 + events.length) break;
      events.push(e);
    }
    return events;
  }

  /**
   * The punto de venta this register last announced (its own sync_register row), what live applies check invoices
   * against. Null when sync is off, when `asRegister` is no longer this register, or when none was announced.
   */
  async announcedPuntoVenta(asRegister: string): Promise<number | null> {
    if (!isUuid(asRegister)) return null;
    const [r] = await this.db.query<{ punto_venta: number | null }>(
      `select r.punto_venta from sync_register r join sync_state s on r.register_id = s.register_id
        where s.register_id = $1::uuid`,
      [asRegister],
    );
    return r?.punto_venta ?? null;
  }

  /**
   * The divergence check's digest (spec "Divergence check"; DIGEST_LINES): per synced table, the lowercase hex SHA-256
   * of its rows' natural keys and clocks, in one statement, so the three tables are read at one point in time. Two
   * registers whose have() vectors are equal and whose data is the same get the same digest. Products and clients count
   * with sync off too (rows keep their clocks), invoices only with sync on. Never log it.
   */
  async digest(): Promise<Digest> {
    const rows = await this.db.query<{ kind: keyof Digest; hash: string }>(DIGEST, [HLC.source]);
    const out: Partial<Digest> = {};
    for (const r of rows) out[r.kind] = r.hash;
    for (const kind of DIGEST_TABLES) if (out[kind] === undefined) throw new Error(`The digest has no ${kind} table`);
    return out as Digest;
  }

  /** Own events not pushed yet (0 while sync is off). */
  async pendingCount(): Promise<number> {
    const [r] = await this.db.query<{ n: number }>(
      `select count(*)::int as n from sync_event e join sync_state s on e.register_id = s.register_id
        where e.seq > s.last_pushed_seq`,
    );
    return r?.n ?? 0;
  }
}
