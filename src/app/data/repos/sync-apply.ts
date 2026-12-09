import { isSignedId } from '../../sync/register-identity';
import type { PriceLoss, PriceValue, SyncConflict, SyncEvent, SyncKind } from '../../sync/sync-types';
import { asRecord, ivaFromColumns, ivaToColumns, isUuid, jsonParam, numericToCents } from '../convert';
import type { Tx } from '../database';
import { clientSearchText } from './client-repo';
import { productSearchText } from './product-repo';

/**
 * Applies other registers' events to this database (spec "Local log", applying remote events). SyncRepo calls it for
 * pulled events, for a snapshot's, and again after a backup restore; it always runs inside the caller's transaction.
 * Every event that gets here is its register's own word: whoever received it checked its proof (verifyEvents).
 */

/** Why an event was refused. */
export type SyncConflictReason =
  | 'same_punto_venta'
  | 'duplicate_key'
  | 'missing_reference'
  | 'invalid_row'
  | 'invalid_event'
  | 'apply_failed'
  /** An invoice that belongs to another register (applyInvoice). */
  | 'not_owner'
  /** Events in a register's name without its proof. Refused where they arrive: nothing of them gets here. */
  | 'bad_signature'
  /** Not a refusal: the event applied, overwriting (or losing to) a concurrent price; see SyncConflict.price. */
  | 'price_overwritten';

/** A SyncConflict whose reason is one of SyncConflictReason. */
export interface RemoteConflict extends SyncConflict {
  reason: SyncConflictReason;
}

export interface ApplyResult {
  /** New events, recorded and applied (whether or not last-writer-wins let them change a row). */
  applied: number;
  /** Events already recorded (or this register's own): nothing was done. */
  skipped: number;
  conflicts: RemoteConflict[];
  /**
   * New events kept in sync_quarantine, not recorded nor applied: stamped more than CLOCK_AHEAD_MS ahead of local time,
   * or behind an earlier event of their register that waits there.
   */
  quarantined: number;
}

/**
 * How far ahead of local time a remote event's clock may run (spec "Clocks that run ahead": Δ, the relay gate's
 * tolerance). A later event waits in sync_quarantine until local time is within this of it.
 */
export const CLOCK_AHEAD_MS = 600_000;

/** One event and the register whose log it belongs to. */
export interface RemoteEvent {
  registerId: string;
  event: SyncEvent;
}

export type RowKind = Exclude<SyncKind, 'register'>;
export const ROW_KINDS: readonly RowKind[] = ['product', 'client', 'invoice'];

/** Columns that never leave this register (spec "Local log"). sync_local_only() in migration 4 lists the same ones. */
export const LOCAL_ONLY: Record<RowKind, readonly string[]> = {
  product: ['sync_hlc', 'updated_at', 'tile_slot', 'search', 'sync_clocks'],
  client: ['sync_hlc', 'updated_at', 'search', 'is_default', 'sync_clocks'],
  invoice: ['sync_hlc', 'updated_at', 'sale_id', 'synced_from', 'cierre_id'],
};

/** The kinds merged column by column (spec "One clock per column"); invoices stay row-level, with one writer each. */
export type ClockedKind = Extract<RowKind, 'product' | 'client'>;

/**
 * Columns that share one clock, so a merge never builds a row nobody wrote (spec "Linked columns merge as one value").
 * sync_clock_groups() in migration 4 lists the same ones.
 */
export const CLOCK_GROUPS: Record<ClockedKind, readonly (readonly string[])[]> = {
  product: [['price', 'iva_kind', 'iva_id']],
  client: [['doc_tipo', 'doc_nro']],
};

const PRICE_GROUP: readonly string[] = CLOCK_GROUPS.product[0];

/** `<15-digit ms>.<6-digit counter>.<register id>`; its `source` also works as a Postgres regular expression. */
export const HLC = /^\d{15}\.\d{6}\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * What finding the local row reads: its id and clocks, what the local-only `search` is built from, and a product's
 * price and IVA (what a concurrent price edit reports).
 */
const MATCH_COLUMNS: Record<RowKind, string> = {
  product: 'id, sync_hlc, sync_clocks, code, barcode, description, price, iva_kind, iva_id',
  client: 'id, sync_hlc, sync_clocks, razon_social, doc_nro',
  invoice: 'id, sync_hlc, synced_from, environment',
};

const DOC_TIPO_SIN_IDENTIFICAR = 99;
const KINDS: ReadonlySet<string> = new Set<SyncKind>(['product', 'client', 'invoice', 'register']);

interface LocalRow extends Record<string, unknown> {
  id: string;
  sync_hlc: string | null;
}

/** Column name → HLC. */
type Clocks = Record<string, string>;

/** An event refused on purpose; `reason` is reported in its SyncConflict. */
class ApplyConflict extends Error {
  constructor(readonly reason: SyncConflictReason) {
    super(reason);
    this.name = 'ApplyConflict';
  }
}

/**
 * Runs `fn` with facturador.applying on, so the sync triggers record nothing. The setting is transaction-local
 * (a failure rolls it back); on success it is set back, in case the caller's transaction goes on writing.
 */
export async function withApplying<T>(tx: Tx, fn: () => Promise<T>): Promise<T> {
  const [prev] = await tx.query<{ v: string | null }>("select current_setting('facturador.applying', true) as v");
  await tx.query("select set_config('facturador.applying', 'on', true)");
  const result = await fn();
  await tx.query("select set_config('facturador.applying', $1, true)", [prev?.v ?? '']);
  return result;
}

/**
 * Applies events with facturador.applying on (nothing is logged as this register's own) and constraints checked per
 * statement, one savepoint per event: one that fails is rolled back and returned as a conflict while the rest apply.
 * Foreign keys go back to deferred afterwards, the schema's default, for a transaction that goes on writing.
 *
 * - `record` (pulled events): each event is first recorded in sync_event, which raises the clock past it; an
 *   already-recorded one is skipped. A refused event stays recorded as seen (and still raises the clock), so it is
 *   reported once; one that is not a well-formed event (isWellFormed) is neither kept nor allowed to move the clock.
 *   A concurrent price edit is reported as `price_overwritten` while the event still counts as applied. A new event
 *   stamped more than CLOCK_AHEAD_MS after `opts.now` (default: now), or behind an earlier event of its register that
 *   waits in sync_quarantine, waits there instead (quarantine); recording an event takes its copy out of there.
 *   Afterwards the coverage of every register in `items` advances (advanceCoverage). `opts.quiet` reports no
 *   `price_overwritten`: a snapshot's events are history, not news.
 * - `replay` (after a restore): the events are already recorded; only their rows are written again, last writer wins
 *   (column by column for products and clients). Nothing is reported as `price_overwritten`, nor quarantined.
 */
export async function applyEvents(
  tx: Tx,
  items: readonly RemoteEvent[],
  ownPuntoVenta: number | null,
  mode: 'record' | 'replay',
  opts: { now?: Date; quiet?: boolean } = {},
): Promise<ApplyResult> {
  const result: ApplyResult = { applied: 0, skipped: 0, conflicts: [], quarantined: 0 };
  const latestMs = (opts.now ?? new Date()).getTime() + CLOCK_AHEAD_MS;
  const waiting = mode === 'record' ? await WaitingEvents.read(tx) : null;
  await withApplying(tx, async () => {
    await tx.query('set constraints all immediate');
    const columns = await syncedColumns(tx);
    for (const { registerId, event: e } of items) {
      let recorded = false;
      await tx.query('savepoint sync_apply');
      try {
        if (!isWellFormed(e)) throw new ApplyConflict('invalid_event');
        if (waiting && (await quarantine(tx, registerId, e, latestMs, waiting))) {
          result.quarantined++;
        } else if (mode === 'replay' || (await recordEvent(tx, registerId, e))) {
          recorded = mode === 'record';
          const report = await applyEvent(tx, registerId, e, ownPuntoVenta, columns, mode);
          result.applied++;
          if (report && opts.quiet !== true) result.conflicts.push(report);
        } else {
          result.skipped++;
        }
      } catch (err) {
        await tx.query('rollback to savepoint sync_apply');
        const reason = conflictReason(err);
        recorded = mode === 'record' && (await recordSeen(tx, registerId, e, reason));
        result.conflicts.push(conflictOf(registerId, e, reason));
      }
      await tx.query('release savepoint sync_apply');
      if (recorded && waiting) await waiting.recorded(tx, registerId, e.seq);
    }
    // Every foreign key is DEFERRABLE INITIALLY DEFERRED (migration rules), so this restores the default.
    await tx.query('set constraints all deferred');
  });
  if (mode === 'record') {
    for (const id of new Set(items.map((i) => i.registerId.toLowerCase()))) {
      if (isUuid(id)) await advanceCoverage(tx, id);
    }
  }
  return result;
}

/**
 * One statement per column (`covered_seq`, `held_seq`): the spec's contiguous-run rule, keyed by $1. `order by ...
 * limit 1`, not `min()`: the planner then walks sync_event_pkey from the mark and stops at the first seq without a
 * successor, instead of reading the register's whole log for an anti-join.
 */
const advanceStatement = (column: 'covered_seq' | 'held_seq'): string => `
update sync_coverage c set ${column} = (
  select e.seq from sync_event e
   where e.register_id = c.register_id and e.seq > c.${column}
     and not exists (select 1 from sync_event f where f.register_id = e.register_id and f.seq = e.seq + 1)
   order by e.seq limit 1)
 where c.register_id = $1
   and exists (select 1 from sync_event e where e.register_id = c.register_id and e.seq = c.${column} + 1)`;
/** The statements advanceCoverage runs, per column ($1: the register id). */
export const COVERAGE_ADVANCE: Readonly<Record<'covered_seq' | 'held_seq', string>> = {
  covered_seq: advanceStatement('covered_seq'),
  held_seq: advanceStatement('held_seq'),
};

/**
 * What this register has of register `registerId` (spec "What a register has"): ensures its sync_coverage row (never
 * for this register itself), then moves covered_seq, and held_seq the same way, to the end of the contiguous run of
 * recorded events that starts right after it. Every recorded event counts, a refused one kept as seen included; a
 * quarantined one is not recorded, so both stop before it. Runs inside the caller's transaction.
 */
export async function advanceCoverage(tx: Tx, registerId: string): Promise<void> {
  await tx.query(
    `insert into sync_coverage (register_id) select $1::uuid
      where not exists (select 1 from sync_state where register_id = $1::uuid)
     on conflict (register_id) do nothing`,
    [registerId],
  );
  await tx.query(COVERAGE_ADVANCE.covered_seq, [registerId]);
  await tx.query(COVERAGE_ADVANCE.held_seq, [registerId]);
}

function isWellFormed(e: SyncEvent): boolean {
  return (
    typeof e === 'object' &&
    e !== null &&
    Number.isSafeInteger(e.seq) &&
    e.seq > 0 &&
    typeof e.hlc === 'string' &&
    HLC.test(e.hlc) &&
    KINDS.has(e.kind) &&
    typeof e.entityId === 'string' &&
    isUuid(e.entityId) &&
    typeof e.payload === 'object' &&
    e.payload !== null &&
    !Array.isArray(e.payload)
  );
}

/**
 * The conflict for an element that could not be applied. A decrypted element may be anything (null, a number, an
 * object with fields of the wrong type): it is never read unguarded, and what it does not say validly is null.
 */
function conflictOf(registerId: string, e: unknown, reason: SyncConflictReason): RemoteConflict {
  const o = typeof e === 'object' && e !== null ? (e as Record<string, unknown>) : {};
  return {
    registerId,
    seq: Number.isSafeInteger(o['seq']) ? (o['seq'] as number) : null,
    kind: typeof o['kind'] === 'string' && KINDS.has(o['kind']) ? (o['kind'] as SyncKind) : null,
    entityId: typeof o['entityId'] === 'string' ? o['entityId'] : null,
    reason,
  };
}

function conflictReason(err: unknown): SyncConflictReason {
  if (err instanceof ApplyConflict) return err.reason;
  const code = typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined;
  if (code === '23505') return 'duplicate_key';
  if (code === '23503') return 'missing_reference';
  if (typeof code === 'string' && /^2[23]/.test(code)) return 'invalid_row';
  return 'apply_failed';
}

const ident = (column: string): string => `"${column}"`;
const text = (v: unknown): string => (typeof v === 'string' ? v : '');

/** Per synced table, the columns an event may set: every column but `id` and the local-only ones. */
async function syncedColumns(tx: Tx): Promise<Record<RowKind, string[]>> {
  const rows = await tx.query<{ table_name: RowKind; column_name: string }>(
    `select table_name, column_name from information_schema.columns
      where table_schema = 'public' and table_name in ('product', 'client', 'invoice')
      order by table_name, ordinal_position`,
  );
  const out: Record<RowKind, string[]> = { product: [], client: [], invoice: [] };
  for (const r of rows) {
    if (r.column_name !== 'id' && !LOCAL_ONLY[r.table_name].includes(r.column_name)) out[r.table_name].push(r.column_name);
  }
  return out;
}

const INSERT_EVENT = `insert into sync_event (register_id, seq, hlc, kind, entity_id, payload, sig, refused)
  values ($1, $2, $3, $4, $5, $6::text::jsonb, $7, $8) on conflict (register_id, seq) do nothing`;

const eventParams = (registerId: string, e: SyncEvent): unknown[] => [
  registerId, e.seq, e.hlc, e.kind, e.entityId, jsonParam(e.payload), e.sig ?? null,
];

/** A well-formed HLC's milliseconds (15 digits: always a safe integer). */
const hlcMs = (hlc: string): number => Number(hlc.slice(0, 15));

/**
 * Per register (lowercase id), the lowest seq waiting in sync_quarantine: read once per applyEvents, then kept in step
 * with what it quarantines and records. A later event of that register waits behind it, so each register's events
 * still apply in seq order across the quarantine (a credit note after the invoice it credits, never refused for good
 * as `missing_reference`).
 */
class WaitingEvents {
  private constructor(private readonly first: Map<string, number>) {}

  static async read(tx: Tx): Promise<WaitingEvents> {
    const rows = await tx.query<{ register_id: string; seq: number | bigint }>(
      'select register_id::text as register_id, min(seq) as seq from sync_quarantine group by register_id',
    );
    return new WaitingEvents(new Map(rows.map((r) => [r.register_id, Number(r.seq)])));
  }

  /** An earlier event of the register waits in sync_quarantine. */
  behind(registerId: string, seq: number): boolean {
    const first = this.first.get(registerId.toLowerCase());
    return first !== undefined && first < seq;
  }

  added(registerId: string, seq: number): void {
    const id = registerId.toLowerCase();
    const first = this.first.get(id);
    if (first === undefined || seq < first) this.first.set(id, seq);
  }

  /**
   * An event was just recorded: its copy in sync_quarantine goes. A copy can only be the register's first waiting
   * event (a later one would have waited behind it instead of being recorded), so nothing is read otherwise.
   */
  async recorded(tx: Tx, registerId: string, seq: number): Promise<void> {
    const id = registerId.toLowerCase();
    if (this.first.get(id) !== seq) return;
    await tx.query('delete from sync_quarantine where register_id = $1 and seq = $2', [id, seq]);
    const [next] = await tx.query<{ seq: number | bigint | null }>(
      'select min(seq) as seq from sync_quarantine where register_id = $1',
      [id],
    );
    if (next?.seq === null || next?.seq === undefined) this.first.delete(id);
    else this.first.set(id, Number(next.seq));
  }
}

/**
 * Spec "Clocks that run ahead": a well-formed event stamped later than `latestMs`, or behind an earlier event of its
 * register that waits (WaitingEvents), and not recorded yet, goes into sync_quarantine (once: a copy already there
 * stays) and is neither recorded nor applied, nor does it move the clock. True when it went there; an already-recorded
 * event is left to recordEvent, which skips it.
 */
async function quarantine(
  tx: Tx,
  registerId: string,
  e: SyncEvent,
  latestMs: number,
  waiting: WaitingEvents,
): Promise<boolean> {
  if (hlcMs(e.hlc) <= latestMs && !waiting.behind(registerId, e.seq)) return false;
  const known = await tx.query('select 1 from sync_event where register_id = $1 and seq = $2', [registerId, e.seq]);
  if (known.length) return false;
  await tx.query(
    `insert into sync_quarantine (register_id, seq, hlc, kind, entity_id, payload, sig)
     values ($1, $2, $3, $4, $5, $6::text::jsonb, $7) on conflict (register_id, seq) do nothing`,
    eventParams(registerId, e),
  );
  waiting.added(registerId, e.seq);
  return true;
}

/** Records a well-formed remote event and raises the clock past it; false when it was already recorded. */
async function recordEvent(tx: Tx, registerId: string, e: SyncEvent): Promise<boolean> {
  const inserted = await tx.query(`${INSERT_EVENT} returning seq`, [...eventParams(registerId, e), null]);
  if (inserted.length === 0) return false;
  await tx.query('select sync_observe_hlc($1)', [e.hlc]);
  return true;
}

/**
 * After its savepoint was rolled back: keeps a refused event as seen, with why, so its conflict is reported once, and
 * raises the clock past it. A malformed event is not kept: its hlc must not move the clock, and as text it could sort after
 * every real one. True when the event is in sync_event now.
 */
async function recordSeen(tx: Tx, registerId: string, e: SyncEvent, reason: SyncConflictReason): Promise<boolean> {
  if (!isWellFormed(e)) return false;
  try {
    await tx.query(INSERT_EVENT, [...eventParams(registerId, e), reason]);
    await tx.query('select sync_observe_hlc($1)', [e.hlc]);
    return true;
  } catch {
    await tx.query('rollback to savepoint sync_apply'); // still one bad event, never the whole page
    return false;
  }
}

/**
 * Applies one event. Returns what it overwrote that the cashier should hear about (a concurrent price edit, only
 * while recording), or null.
 */
async function applyEvent(
  tx: Tx,
  registerId: string,
  e: SyncEvent,
  ownPuntoVenta: number | null,
  columns: Record<RowKind, string[]>,
  mode: 'record' | 'replay',
): Promise<RemoteConflict | null> {
  if (e.kind === 'register') {
    await applyRegister(tx, registerId, e);
    return null;
  }
  if (e.kind === 'invoice') {
    await applyInvoice(tx, registerId, e, ownPuntoVenta, columns.invoice);
    return null;
  }
  return applyClocked(tx, registerId, e.kind, e, columns[e.kind], mode);
}

/**
 * An invoice: only the register it belongs to may change it (`synced_from`; spec "What a signature allows"), and its
 * later writes win. A register that takes over (mayTakeOver) sends it with the clock it already had, so at the same
 * clock the copy still becomes its own.
 */
async function applyInvoice(
  tx: Tx,
  registerId: string,
  e: SyncEvent,
  ownPuntoVenta: number | null,
  columns: string[],
): Promise<void> {
  if (ownPuntoVenta !== null && e.payload['pto_vta'] === ownPuntoVenta) {
    throw new ApplyConflict('same_punto_venta');
  }
  const local = await findLocal(tx, 'invoice', e);
  const cols = columns.filter((c) => Object.hasOwn(e.payload, c));
  const extra = localOnlyValues('invoice', { ...local, ...e.payload }, registerId);
  if (!local) {
    await insertRow(tx, 'invoice', e, cols, extra, null, e.hlc);
    return;
  }
  const changesHands = local['synced_from'] !== registerId.toLowerCase();
  if (changesHands && !(await mayTakeOver(tx, registerId.toLowerCase(), local))) throw new ApplyConflict('not_owner');
  if (local.sync_hlc === null || local.sync_hlc < e.hlc || (changesHands && local.sync_hlc === e.hlc)) {
    await updateRow(tx, 'invoice', e, local.id, cols, extra, null, e.hlc);
  }
  // Otherwise the local row was written later: last writer wins, nothing changes.
}

/**
 * Whether `author` may take the local invoice from its owner (another register, or no one yet):
 * - no `synced_from`: it is this register's own when its log holds it, or when it belongs to another AFIP environment
 *   (whose invoices are never logged). Otherwise it came in another device's backup, and its register claims it;
 * - an owner from before signatures (its id names no key): its device signs its invoices again under a new id;
 * - any other owner: only when `author` announced, with that register's proof, that it replaces it.
 */
async function mayTakeOver(tx: Tx, author: string, local: LocalRow): Promise<boolean> {
  const owner = local['synced_from'];
  if (typeof owner !== 'string') {
    const [own] = await tx.query(
      `select 1 from sync_state s
        where s.environment <> $2
           or exists (select 1 from sync_event e where e.register_id = s.register_id and e.kind = 'invoice' and e.entity_id = $1)`,
      [local.id, local['environment']],
    );
    return own === undefined;
  }
  if (!isSignedId(owner)) return true;
  const [handover] = await tx.query(
    `select 1 from sync_event where register_id = $1 and kind = 'register' and refused is null
        and payload -> 'replaces' @> jsonb_build_array(jsonb_build_object('id', $2::text)) limit 1`,
    [author, owner],
  );
  return handover !== undefined;
}

/**
 * A product or client, column by column: each column (or group of columns) takes the remote value only when its
 * remote clock is later than the local one; the rest stays. A row found by code or document keeps its own id.
 */
async function applyClocked(
  tx: Tx,
  registerId: string,
  kind: ClockedKind,
  e: SyncEvent,
  columns: string[],
  mode: 'record' | 'replay',
): Promise<RemoteConflict | null> {
  const cols = columns.filter((c) => Object.hasOwn(e.payload, c));
  const remote = remoteClocks(e, cols);
  const base = priceBase(e);
  const local = await findLocal(tx, kind, e);
  if (!local) {
    const extra = localOnlyValues(kind, e.payload, registerId);
    await insertRow(tx, kind, e, cols, extra, remote, greatest(Object.values(remote)) || e.hlc);
    return null;
  }
  const localClocks = clocksOfRow(local, columns);
  const merged = mergeColumns(cols, CLOCK_GROUPS[kind], localClocks, remote);
  const values: Record<string, unknown> = { ...local };
  for (const c of merged.take) values[c] = e.payload[c];
  const report =
    mode === 'record' && kind === 'product' && base !== null
      ? await priceLoss(tx, registerId, e, base, local, localClocks, remote, merged.take, values)
      : null;
  if (merged.take.length) {
    // Never store an empty clock: a column no side had a clock for is left to the next local write to stamp.
    const stored = Object.fromEntries(Object.entries({ ...localClocks, ...merged.clocks }).filter(([, h]) => h !== ''));
    await updateRow(tx, kind, e, local.id, merged.take, localOnlyValues(kind, values, registerId), stored, greatest(Object.values(stored)));
  }
  return report;
}

/** The greatest clock (text order, as `collate "C"`); '' for none. */
function greatest(clocks: readonly string[]): string {
  return clocks.reduce((max, h) => (h > max ? h : max), '');
}

/**
 * Per-column last writer wins (spec "One clock per column"). Each group, and each other column on its own, compares
 * the greatest clock of its members, in text order as `collate "C"`. The remote side wins only when its clock is
 * strictly greater: then every member is taken, each with its remote clock; otherwise each keeps its local clock.
 * A missing clock counts as ''. Pure.
 */
export function mergeColumns(
  columns: readonly string[],
  groups: readonly (readonly string[])[],
  local: Readonly<Record<string, string>>,
  remote: Readonly<Record<string, string>>,
): { take: string[]; clocks: Record<string, string> } {
  const clockOf = (side: Readonly<Record<string, string>>, c: string): string =>
    Object.hasOwn(side, c) ? side[c] : '';
  const units: (readonly string[])[] = groups.map((g) => g.filter((c) => columns.includes(c))).filter((g) => g.length);
  const grouped = new Set(units.flat());
  for (const c of columns) if (!grouped.has(c)) units.push([c]);
  const taken = new Set<string>();
  const clocks: Record<string, string> = {};
  for (const unit of units) {
    const remoteWins = greatest(unit.map((c) => clockOf(remote, c))) > greatest(unit.map((c) => clockOf(local, c)));
    for (const c of unit) {
      clocks[c] = clockOf(remoteWins ? remote : local, c);
      if (remoteWins) taken.add(c);
    }
  }
  return { take: columns.filter((c) => taken.has(c)), clocks };
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * The remote clock of each column the event carries: its `clocks` entry, else the event's hlc (an event without
 * `clocks`, from an older version, has every column at its hlc). `clocks` that is not an object, or holds a value that
 * is not an HLC or is later than the event, makes the event invalid.
 */
function remoteClocks(e: SyncEvent, cols: readonly string[]): Clocks {
  const raw = e.payload['clocks'];
  let given: Readonly<Record<string, unknown>> = {};
  if (raw !== undefined) {
    if (!isObject(raw)) throw new ApplyConflict('invalid_event');
    for (const h of Object.values(raw)) {
      if (typeof h !== 'string' || !HLC.test(h) || h > e.hlc) throw new ApplyConflict('invalid_event');
    }
    given = raw;
  }
  const out: Clocks = {};
  for (const c of cols) out[c] = Object.hasOwn(given, c) ? (given[c] as string) : e.hlc;
  return out;
}

/** The price clock a product edit overwrote (`price_base`), or null; anything but an HLC or null is invalid. */
function priceBase(e: SyncEvent): string | null {
  const base = e.payload['price_base'];
  if (base === undefined || base === null) return null;
  if (typeof base !== 'string' || !HLC.test(base)) throw new ApplyConflict('invalid_event');
  return base;
}

/** The local row's column clocks: its sync_clocks, else every column at its sync_hlc, else ''. */
function clocksOfRow(local: LocalRow, columns: readonly string[]): Clocks {
  const stored = local['sync_clocks'];
  const out: Clocks = {};
  for (const c of columns) {
    const h = isObject(stored) && Object.hasOwn(stored, c) ? stored[c] : undefined;
    out[c] = typeof h === 'string' ? h : (local.sync_hlc ?? '');
  }
  return out;
}

/** A price and IVA as stored or as an event carries them; null when they are not a valid pair. */
function priceValue(price: unknown, ivaKind: unknown, ivaId: unknown): PriceValue | null {
  if (!(typeof price === 'number' || (typeof price === 'string' && price.trim() !== ''))) return null;
  const cents = numericToCents(price);
  if (!Number.isSafeInteger(cents) || cents < 0) return null;
  if (ivaKind !== 'gravado' && ivaKind !== 'exento' && ivaKind !== 'no_gravado') return null;
  if (ivaId !== null && typeof ivaId !== 'number') return null;
  if (ivaKind !== 'gravado' && ivaId !== null) return null;
  try {
    return { price: cents, iva: ivaFromColumns(ivaKind, ivaId) };
  } catch {
    return null;
  }
}

const samePrice = (a: PriceValue, b: PriceValue): boolean => {
  const [x, y] = [ivaToColumns(a.iva), ivaToColumns(b.iva)];
  return a.price === b.price && x.kind === y.kind && x.id === y.id;
};

/**
 * A concurrent price edit, reported once (spec "Linked columns merge as one value"). Both writes changed the price
 * without seeing each other, to different values: the event changed it from `base`, older than the local price
 * write, and that local write changed it from a price older than the event's (localWriteMissed). The losing value
 * (the local one when the event wins, else the event's) is reported; the event still applies.
 */
async function priceLoss(
  tx: Tx,
  registerId: string,
  e: SyncEvent,
  base: string,
  local: LocalRow,
  localClocks: Clocks,
  remote: Clocks,
  take: readonly string[],
  merged: Record<string, unknown>,
): Promise<RemoteConflict | null> {
  const lg = greatest(PRICE_GROUP.map((c) => localClocks[c] ?? ''));
  const rg = greatest(PRICE_GROUP.map((c) => remote[c] ?? ''));
  // The event saw the local price write (or is it).
  if (!(lg > base) || lg === rg) return null;
  const mine = priceValue(local['price'], local['iva_kind'], local['iva_id']);
  const theirs = priceValue(e.payload['price'], e.payload['iva_kind'], e.payload['iva_id'] ?? null);
  if (!mine || !theirs || samePrice(mine, theirs)) return null;
  if (!(await localWriteMissed(tx, lg, rg))) return null;
  const remoteWins = PRICE_GROUP.some((c) => take.includes(c));
  const price: PriceLoss = {
    code: text(merged['code']),
    description: text(merged['description']),
    lost: remoteWins ? mine : theirs,
    kept: remoteWins ? theirs : mine,
  };
  return { ...conflictOf(registerId, e, 'price_overwritten'), price };
}

/**
 * True when the local write that stamped price clock `lg` had not seen price clock `rg`: its event (found by the
 * register `lg` names and `lg` itself) changed the price from a `price_base` older than `rg`. A price clock without
 * such an event (a row from a snapshot or from turning sync on, a write of an older version, which carries no
 * price_base) says nothing about concurrency, so it is false: a write that saw the event's price, delivered here
 * before it, is not reported.
 */
async function localWriteMissed(tx: Tx, lg: string, rg: string): Promise<boolean> {
  if (!HLC.test(lg)) return false;
  const rows = await tx.query<{ base: string }>(
    `select payload ->> 'price_base' as base from sync_event
      where register_id = split_part($1, '.', 3)::uuid and hlc = $1 and kind = 'product'
        and jsonb_typeof(payload -> 'price_base') = 'string'`,
    [lg],
  );
  return rows.some((r) => HLC.test(r.base) && r.base < rg);
}

/** What a well-formed `register` event announces (RegisterPayload). */
interface Announcement {
  name: string;
  puntoVenta: number | null;
  /** Register ids this one replaces (the same device, before it turned sync off and on again), lowercase. */
  replaces: string[];
}

/**
 * The announcement of `registerId`'s `register` event, or null when it is malformed (about another register, no
 * name, a punto de venta that is not an integer). `replaces` is a list of handovers, whose proofs were checked with the
 * event's; a malformed one counts as none. A register never replaces itself.
 */
function announcementOf(registerId: string, e: Pick<SyncEvent, 'entityId' | 'payload'>): Announcement | null {
  const name = e.payload['name'];
  const puntoVenta = e.payload['puntoVenta'] ?? null;
  if (e.entityId !== registerId || typeof name !== 'string' || !(puntoVenta === null || Number.isInteger(puntoVenta))) {
    return null;
  }
  const r = e.payload['replaces'];
  const ids = Array.isArray(r) ? r.map((h: unknown) => asRecord(h)?.['id']) : [];
  const valid = ids.every((id): id is string => typeof id === 'string' && isUuid(id));
  const self = registerId.toLowerCase();
  const replaces = valid ? [...new Set(ids.map((id) => id.toLowerCase()))].filter((id) => id !== self) : [];
  return { name, puntoVenta: puntoVenta as number | null, replaces };
}

/**
 * Every register id that a recorded announcement replaces (this register's own announcements included). Recorded
 * events are kept, so a replaced register stays replaced whatever order its events and the replacing ones arrive in.
 */
export async function replacedRegisters(tx: Pick<Tx, 'query'>): Promise<Set<string>> {
  const rows = await tx.query<{ register_id: string; entity_id: string; payload: Record<string, unknown> }>(
    `select register_id, entity_id, payload from sync_event
      where kind = 'register' and jsonb_typeof(payload -> 'replaces') = 'array'`,
  );
  const out = new Set<string>();
  for (const r of rows) {
    for (const id of announcementOf(r.register_id, { entityId: r.entity_id, payload: r.payload })?.replaces ?? []) out.add(id);
  }
  return out;
}

/**
 * Upserts the announcing register in sync_register when the hlc is newer, unless an announcement replaced it, and
 * removes the registers this one replaces (never this register itself).
 */
async function applyRegister(tx: Tx, registerId: string, e: SyncEvent): Promise<void> {
  const a = announcementOf(registerId, e);
  if (!a) throw new ApplyConflict('invalid_event');
  const replaced = await replacedRegisters(tx);
  for (const id of a.replaces) replaced.add(id);
  if (a.replaces.length) {
    await tx.query(
      `delete from sync_register
        where register_id = any($1::uuid[]) and register_id not in (select register_id from sync_state)`,
      [a.replaces],
    );
  }
  if (replaced.has(registerId.toLowerCase())) return;
  await tx.query(
    `insert into sync_register (register_id, name, punto_venta, hlc) values ($1, $2, $3, $4)
     on conflict (register_id) do update set
       name = excluded.name, punto_venta = excluded.punto_venta, hlc = excluded.hlc, updated_at = now()
     where sync_register.hlc < excluded.hlc collate "C"`,
    [registerId, a.name, a.puntoVenta, e.hlc],
  );
}

/** The local row an event is about: by id; else a product by code, an identified client by document. */
async function findLocal(tx: Tx, kind: RowKind, e: SyncEvent): Promise<LocalRow | null> {
  const select = `select ${MATCH_COLUMNS[kind]} from ${kind}`;
  const [byId] = await tx.query<LocalRow>(`${select} where id = $1`, [e.entityId]);
  if (byId) return byId;
  const p = e.payload;
  if (kind === 'product' && typeof p['code'] === 'string') {
    const [byCode] = await tx.query<LocalRow>(`${select} where code = $1`, [p['code']]);
    return byCode ?? null;
  }
  if (
    kind === 'client' &&
    typeof p['doc_tipo'] === 'number' &&
    p['doc_tipo'] !== DOC_TIPO_SIN_IDENTIFICAR &&
    typeof p['doc_nro'] === 'string'
  ) {
    const [byDoc] = await tx.query<LocalRow>(
      `${select} where doc_tipo = $1 and doc_nro = $2 and doc_tipo <> ${DOC_TIPO_SIN_IDENTIFICAR}`,
      [p['doc_tipo'], p['doc_nro']],
    );
    return byDoc ?? null;
  }
  return null;
}

/**
 * The local-only columns an applied row still needs: `search`, built as ProductRepo and ClientRepo build it, and an
 * invoice's `synced_from`, the register that wrote it (what makes it a read-only copy here).
 */
function localOnlyValues(kind: RowKind, row: Record<string, unknown>, registerId: string): Record<string, string> {
  if (kind === 'product') {
    const barcode = row['barcode'];
    return {
      search: productSearchText({
        code: text(row['code']),
        barcode: typeof barcode === 'string' ? barcode : null,
        description: text(row['description']),
      }),
    };
  }
  if (kind === 'client') {
    return { search: clientSearchText({ razonSocial: text(row['razon_social']), docNro: text(row['doc_nro']) }) };
  }
  return { synced_from: registerId };
}

/** Casts for the local-only values that are not text. */
const LOCAL_ONLY_CAST: Readonly<Record<string, string>> = { synced_from: '::uuid' };
const castOf = (column: string): string => LOCAL_ONLY_CAST[column] ?? '';

/**
 * Inserts the event's row (no tile, no sale: those columns keep their defaults; an invoice is marked as a copy), with
 * its clock and, for a product or client, its column clocks.
 */
async function insertRow(
  tx: Tx,
  kind: RowKind,
  e: SyncEvent,
  cols: string[],
  extra: Record<string, string>,
  clocks: Clocks | null,
  hlc: string,
): Promise<void> {
  const params: unknown[] = [e.entityId, jsonParam(e.payload), hlc];
  const names = ['id', ...cols, 'sync_hlc'];
  const values = ['$1::uuid', ...cols.map((c) => `r.${ident(c)}`), '$3'];
  if (clocks) {
    params.push(jsonParam(clocks));
    names.push('sync_clocks');
    values.push(`$${params.length}::text::jsonb`);
  }
  for (const [column, value] of Object.entries(extra)) {
    params.push(value);
    names.push(column);
    values.push(`$${params.length}${castOf(column)}`);
  }
  await tx.query(
    `insert into ${kind} (${names.map(ident).join(', ')})
     select ${values.join(', ')} from jsonb_populate_record(null::${kind}, $2::text::jsonb) r`,
    params,
  );
}

/**
 * Overwrites the columns `cols` of the local row with the event's values, never its id, tile or sale, and sets its
 * clock (and a product's or client's column clocks). A row found by code or document keeps its own id: this
 * register's sales point at it, and an open sale holds that id in memory and writes it back on save.
 */
async function updateRow(
  tx: Tx,
  kind: RowKind,
  e: SyncEvent,
  localId: string,
  cols: string[],
  extra: Record<string, string>,
  clocks: Clocks | null,
  hlc: string,
): Promise<void> {
  const params: unknown[] = [localId, jsonParam(e.payload), hlc];
  const sets = [...cols.map((c) => `${ident(c)} = r.${ident(c)}`), 'sync_hlc = $3', 'updated_at = now()'];
  if (clocks) {
    params.push(jsonParam(clocks));
    sets.push(`sync_clocks = $${params.length}::text::jsonb`);
  }
  for (const [column, value] of Object.entries(extra)) {
    params.push(value);
    sets.push(`${ident(column)} = $${params.length}${castOf(column)}`);
  }
  await tx.query(
    `update ${kind} t set ${sets.join(', ')}
       from jsonb_populate_record(null::${kind}, $2::text::jsonb) r where t.id = $1::uuid`,
    params,
  );
}
