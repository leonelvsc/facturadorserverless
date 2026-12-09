import { asRecord, isCount, isUuid } from '../../data/convert';
import type { RemoteEvent } from '../../data/repos/sync-apply';
import type { Snapshot } from '../../data/repos/sync-repo';
import type { EmitterCondition } from '../../domain/invoice-rules';
import { parseHaveVector } from '../have-vector';
import { type RegisterIdentity, signEvents, verifyEvents } from '../register-identity';
import type { HaveVector, SyncKind } from '../sync-types';
import type { LiveLink } from './link';

/**
 * The compacted transfer on a live link (spec "Compacted pairing transfer", "Expired history is said, not silent",
 * "Snapshots at a fixed vector"): one register's Snapshot (SyncRepo.snapshot) sent as `snapshot-begin` (the vector and
 * cursor it reflects, how many row events follow, and for a pairing the empresa), its `register` events and the events
 * that rebuild its rows in chunks of at most SNAPSHOT_CHUNK, then `snapshot-end`. A resync over the mesh and a pairing (Task 10) both use it;
 * the receiver answers a pairing with `snapshot-done` once it has stored everything.
 *
 * The receiving side (SnapshotReceiver) checks that every event was signed by its register, whoever sends the snapshot,
 * then hands each message to a SnapshotSink in order, one at a time, and settles `done`. Never log a message: rows, events and the empresa are the business's data.
 *
 * Transfer ids (ruling C4): `snapshot-begin` carries a random uuid `transfer`, and every later message of that transfer
 * echoes it (`snapshot-done` included). A receiver takes the transfer its begin names and drops the messages of any
 * other, so what is left of an earlier transfer on the same link (a resync asked again, a pairing tried again) never
 * breaks the current one.
 *
 * Where a snapshot claims more than its events carry. The receiver raises its coverage to the vector and may take the
 * sender's cursor, though some writes the vector or cursor covers are in no event of it:
 * - an event the sender refused (recorded as seen: a duplicate key, a credit note without its invoice, an invoice of
 *   the sender's own punto de venta): the sender's coverage moved past it, and so does the receiver's. The receiver
 *   would refuse it too, except an invoice of the sender's punto de venta, which only two registers sharing one (a
 *   misconfiguration Cajas reports as a conflict) produce;
 * - an event the sender holds in quarantine (its clock runs ahead) from a bundle before its cursor: the coverage stops
 *   before it, but the cursor is past its bundle, so it comes live from a register that holds it, not from the mailbox.
 * An event more than 10 minutes ahead of the receiver's clock is not one of these: it waits in the receiver's quarantine,
 * and no coverage is raised for its register (SyncRepo.finishSnapshot). This is acceptable because every column is
 * last-writer-wins, so the entity's next write repairs it, and the divergence check shows "Datos distintos" meanwhile. A
 * sender can also leave events out on purpose: signatures prove who wrote what arrives, not that everything did.
 *
 * No Angular and no PGlite: only relative imports, types aside.
 */

/** Events or rows per message at most (as the mailbox's bundles); fewer when the message would not fit the link. */
export const SNAPSHOT_CHUNK = 500;
/** A receiver gives up after this long without a message. */
export const SNAPSHOT_IDLE_MS = 60_000;
/**
 * The largest snapshot message, in UTF-8 bytes before sealing: well below the link's 4 MiB (MAX_MESSAGE_BYTES in
 * frames.ts), because events travel uncompressed and the link sends one message at a time. At 1 Mbps one takes about
 * 4 s, so it never holds back a pong for the 15 s that close a link.
 */
export const MAX_SNAPSHOT_MESSAGE_BYTES = 512 * 1024;

/** The empresa a pairing copies (spec "What A sends"), as the company form holds it. */
export interface PairingEmpresa {
  cuit: string;
  razonSocial: string;
  condicionIva: EmitterCondition;
  domicilio: string;
  inicioActividades: string;
  iibb: string;
}

/** What only a pairing's snapshot carries: the empresa, the AFIP environment, and how many registers the group knows. */
export interface PairingInfo {
  empresa: PairingEmpresa;
  environment: 'homo' | 'prod';
  knownRegisters: number;
}

export type SnapshotMessage =
  | {
      type: 'snapshot-begin';
      transfer: string;
      from: string;
      fromName: string;
      vector: HaveVector;
      cursor: string | null;
      rows: number;
      pairing: PairingInfo | null;
    }
  | { type: 'snapshot-registers'; transfer: string; events: RemoteEvent[] }
  | { type: 'snapshot-rows'; transfer: string; rows: RemoteEvent[] }
  | { type: 'snapshot-end'; transfer: string }
  | { type: 'snapshot-done'; transfer: string };

export type SnapshotBegin = Extract<SnapshotMessage, { type: 'snapshot-begin' }>;

/** Why a SnapshotReceiver gave up: its `code` (fixed words, never data), next to the sink's own errors. */
export class SnapshotError extends Error {
  constructor(readonly code: string) {
    super(`The snapshot transfer failed: ${code}`);
    this.name = 'SnapshotError';
  }
}

const utf8 = new TextEncoder();
/** A message's size on the link before sealing: its JSON in UTF-8 (a row's text may hold any character). */
const bytesOf = (message: SnapshotMessage): number => utf8.encode(JSON.stringify(message)).length;

/** `snap` with a proof on each of `identity`'s own events; the others carry the one they came with. */
export async function signSnapshot(identity: RegisterIdentity, snap: Snapshot): Promise<Snapshot> {
  const sign = (items: readonly RemoteEvent[]): Promise<RemoteEvent[]> =>
    Promise.all(items.map(async (r) => (r.registerId.toLowerCase() === identity.id ? { ...r, event: (await signEvents(identity, [r.event]))[0] } : r)));
  return { ...snap, registerEvents: await sign(snap.registerEvents), rows: await sign(snap.rows) };
}

/**
 * Sends `snap` (signed: signSnapshot) on the link: begin, its register events, its rows, end, every message under one transfer id (`head.transfer`,
 * else a new random uuid), which it resolves to. Each chunk holds at most SNAPSHOT_CHUNK items, halved while its message
 * is over MAX_SNAPSHOT_MESSAGE_BYTES (measured in UTF-8 bytes; the smaller size holds for the rest of the transfer). One
 * item that cannot fit alone rejects with a RangeError, as does a link that refuses a message.
 */
export async function sendSnapshot(
  link: LiveLink,
  snap: Snapshot,
  head: { fromName: string; pairing: PairingInfo | null; transfer?: string },
): Promise<string> {
  const transfer = head.transfer ?? crypto.randomUUID();
  await link.send({
    type: 'snapshot-begin',
    transfer,
    from: snap.from,
    fromName: head.fromName,
    vector: snap.vector,
    cursor: snap.cursor,
    rows: snap.rows.length,
    pairing: head.pairing,
  } satisfies SnapshotMessage);
  await sendChunks(link, snap.registerEvents, (events) => ({ type: 'snapshot-registers', transfer, events }));
  await sendChunks(link, snap.rows, (rows) => ({ type: 'snapshot-rows', transfer, rows }));
  await link.send({ type: 'snapshot-end', transfer } satisfies SnapshotMessage);
  return transfer;
}

async function sendChunks<T>(link: LiveLink, items: readonly T[], message: (chunk: T[]) => SnapshotMessage): Promise<void> {
  let size = SNAPSHOT_CHUNK;
  for (let at = 0; at < items.length; ) {
    let chunk = items.slice(at, at + size);
    let m = message(chunk);
    let bytes = bytesOf(m);
    while (bytes > MAX_SNAPSHOT_MESSAGE_BYTES && chunk.length > 1) {
      size = Math.ceil(chunk.length / 2);
      chunk = chunk.slice(0, size);
      m = message(chunk);
      bytes = bytesOf(m);
    }
    if (bytes > MAX_SNAPSHOT_MESSAGE_BYTES) throw new RangeError('One item of the snapshot does not fit in a live message');
    await link.send(m);
    at += chunk.length;
  }
}

/** Where a received snapshot goes, one call at a time, in order. */
export interface SnapshotSink {
  begin(m: SnapshotBegin): Promise<void>;
  registers(events: RemoteEvent[]): Promise<void>;
  rows(rows: RemoteEvent[]): Promise<void>;
  end(): Promise<void>;
}

type ReceiverState = 'waiting' | 'receiving' | 'ended' | 'finished' | 'failed';

/**
 * Receives one snapshot transfer: the one the first `snapshot-begin` names. Until then every other message is dropped (it
 * belongs to an earlier transfer), and so is, afterwards, any message of another transfer. `handle` takes each message as
 * it arrives and checks the order of the transfer's own there: `snapshot-begin` first, then register events and rows,
 * then `snapshot-end`, nothing after it (`snapshot-done` never comes to a receiver). The sink gets them one at a time, in
 * order. `done` resolves once the sink handled `end`, and rejects (SnapshotError with a fixed `code`, or the sink's own
 * error) on:
 * - a message of the transfer out of order (`order`);
 * - an event that its register did not sign (`forged`): its message never reaches the sink;
 * - an end whose rows do not add up to the count begin announced (`incomplete`): a chunk went missing;
 * - SNAPSHOT_IDLE_MS without a message, from the start or the last one (`idle`);
 * - fail(reason), e.g. the link closed (`closed`), unless end has arrived already: the transfer is whole then;
 * - a sink call that rejects.
 * After it rejects, nothing more reaches the sink. `handle` never rejects: it resolves once its message was handled or
 * dropped.
 */
export class SnapshotReceiver {
  readonly done: Promise<void>;
  private state: ReceiverState = 'waiting';
  /** The transfer the begin named; null until it came. */
  private transfer: string | null = null;
  private expectedRows = 0;
  private receivedRows = 0;
  private queue: Promise<void> = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private settle!: { resolve: () => void; reject: (e: unknown) => void };

  constructor(
    private readonly sink: SnapshotSink,
    private readonly idleMs = SNAPSHOT_IDLE_MS,
  ) {
    this.done = new Promise<void>((resolve, reject) => (this.settle = { resolve, reject }));
    // Whoever holds the receiver may never look at `done`: its rejection is not an unhandled one.
    this.done.catch(() => undefined);
    this.arm();
  }

  handle(m: SnapshotMessage): Promise<void> {
    if (this.state === 'finished' || this.state === 'failed') return Promise.resolve();
    // Another transfer's message (an earlier one's, late): not this receiver's to judge.
    if (this.state === 'waiting' ? m.type !== 'snapshot-begin' : m.transfer !== this.transfer) return Promise.resolve();
    if (!this.accepts(m)) {
      this.reject(new SnapshotError('order'));
      return Promise.resolve();
    }
    if (m.type === 'snapshot-begin') {
      this.state = 'receiving';
      this.transfer = m.transfer;
      this.expectedRows = m.rows;
    } else if (m.type === 'snapshot-rows') {
      this.receivedRows += m.rows.length;
    } else if (m.type === 'snapshot-end') {
      this.state = 'ended';
      this.clearTimer();
      if (this.receivedRows !== this.expectedRows) {
        this.reject(new SnapshotError('incomplete'));
        return Promise.resolve();
      }
    }
    if (this.state !== 'ended') this.arm();
    const job = this.queue.then(async () => {
      if (this.state === 'failed') return;
      try {
        await this.deliver(m);
      } catch (e) {
        this.reject(e);
        return;
      }
      if (m.type === 'snapshot-end' && this.state === 'ended') {
        this.state = 'finished';
        this.settle.resolve();
      }
    });
    this.queue = job;
    return job;
  }

  /** Gives up (the link closed, the mesh stopped): `done` rejects with SnapshotError(reason), unless end has arrived. */
  fail(reason: string): void {
    if (this.state === 'ended' || this.state === 'finished' || this.state === 'failed') return;
    this.reject(new SnapshotError(reason));
  }

  private accepts(m: SnapshotMessage): boolean {
    switch (this.state) {
      case 'waiting':
        return m.type === 'snapshot-begin';
      case 'receiving':
        return m.type === 'snapshot-registers' || m.type === 'snapshot-rows' || m.type === 'snapshot-end';
      default:
        return false;
    }
  }

  private async deliver(m: SnapshotMessage): Promise<void> {
    switch (m.type) {
      case 'snapshot-begin':
        return this.sink.begin(m);
      case 'snapshot-registers':
        await this.verify(m.events);
        return this.sink.registers(m.events);
      case 'snapshot-rows':
        await this.verify(m.rows);
        return this.sink.rows(m.rows);
      case 'snapshot-end':
        return this.sink.end();
      case 'snapshot-done':
        return;
    }
  }

  private async verify(items: readonly RemoteEvent[]): Promise<void> {
    const genuine = await Promise.all(items.map((r) => verifyEvents(r.registerId, [r.event])));
    if (!genuine.every(Boolean)) throw new SnapshotError('forged');
    // The transfer may have failed meanwhile: what was waiting here goes nowhere.
    if (this.state === 'failed') throw new SnapshotError('closed');
  }

  private reject(e: unknown): void {
    if (this.state === 'finished' || this.state === 'failed') return;
    this.state = 'failed';
    this.clearTimer();
    this.settle.reject(e);
  }

  private arm(): void {
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      this.reject(new SnapshotError('idle'));
    }, this.idleMs);
  }

  private clearTimer(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }
}

// Parsing what a link delivers (parseLiveMessage hands the snapshot types here).

const SNAPSHOT_TYPES: ReadonlySet<unknown> = new Set<SnapshotMessage['type']>([
  'snapshot-begin',
  'snapshot-registers',
  'snapshot-rows',
  'snapshot-end',
  'snapshot-done',
]);
const REGISTER_KIND: readonly SyncKind[] = ['register'];
const ROW_KINDS: readonly SyncKind[] = ['product', 'client', 'invoice'];
const CONDITIONS: readonly unknown[] = ['RI', 'MONO', 'EXENTO'] satisfies EmitterCondition[];
/** As a status's name (live-messages.ts). */
const MAX_NAME = 100;
/** The function's cursor is `<seconds>.<nanos>.<id>` (an id of at most 100 characters), maybe marked `r:`. */
const MAX_CURSOR = 256;
/** An HLC is 59 characters, a uuid 36. */
const MAX_ID = 100;
const MAX_TEXT = 500;
/** A proof is 128 characters. */
const MAX_SIG = 200;

const isText = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max;

/** Whether a received value says it is a snapshot message (well formed or not). */
export function isSnapshotType(type: unknown): type is SnapshotMessage['type'] {
  return SNAPSHOT_TYPES.has(type);
}

/**
 * A snapshot message of type `type`, or null when malformed. Strict shapes: every message with a uuid `transfer`; a
 * `begin` with a uuid `from`, a name of at most 100 characters, a vector of uuids to counts, a cursor (null or at most
 * 256 characters), a row count and a pairing (null or well formed); register events (at most 500) of `register` kind and
 * row events (at most 500) of a product, client or invoice, each with a uuid register, an object payload and a proof. Ids
 * come out in lower case where they key something; the receiver checks the proofs, and what an event says is checked again
 * where it is applied (applyEvents). Unknown fields are dropped.
 */
export function parseSnapshotMessage(o: Record<string, unknown>): SnapshotMessage | null {
  const raw = o['transfer'];
  if (typeof raw !== 'string' || !isUuid(raw)) return null;
  const transfer = raw.toLowerCase();
  switch (o['type']) {
    case 'snapshot-begin': {
      const { from, fromName, rows } = o;
      const vector = parseHaveVector(o['vector']);
      const cursor = o['cursor'];
      const pairing = o['pairing'] === null ? null : parsePairing(o['pairing']);
      if (typeof from !== 'string' || !isUuid(from) || !isText(fromName, MAX_NAME) || vector === null || !isCount(rows)) return null;
      if (!(cursor === null || (isText(cursor, MAX_CURSOR) && cursor !== '')) || pairing === undefined) return null;
      return { type: 'snapshot-begin', transfer, from: from.toLowerCase(), fromName, vector, cursor, rows, pairing };
    }
    case 'snapshot-registers': {
      const events = parseEvents(o['events'], REGISTER_KIND);
      return events === null ? null : { type: 'snapshot-registers', transfer, events };
    }
    case 'snapshot-rows': {
      const rows = parseEvents(o['rows'], ROW_KINDS);
      return rows === null ? null : { type: 'snapshot-rows', transfer, rows };
    }
    case 'snapshot-end':
    case 'snapshot-done':
      return { type: o['type'], transfer };
    default:
      return null;
  }
}

/** A pairing's info, or undefined when malformed. */
function parsePairing(v: unknown): PairingInfo | undefined {
  const p = asRecord(v);
  const e = asRecord(p?.['empresa']);
  if (p === null || e === null) return undefined;
  const { cuit, razonSocial, condicionIva, domicilio, inicioActividades, iibb } = e;
  const { environment, knownRegisters } = p;
  if (
    typeof cuit !== 'string' ||
    !/^\d{11}$/.test(cuit) ||
    !isText(razonSocial, MAX_TEXT) ||
    !CONDITIONS.includes(condicionIva) ||
    !isText(domicilio, MAX_TEXT) ||
    typeof inicioActividades !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}$/.test(inicioActividades) ||
    !isText(iibb, MAX_TEXT) ||
    (environment !== 'homo' && environment !== 'prod') ||
    !isCount(knownRegisters)
  ) {
    return undefined;
  }
  return {
    empresa: { cuit, razonSocial, condicionIva: condicionIva as EmitterCondition, domicilio, inicioActividades, iibb },
    environment,
    knownRegisters,
  };
}

/** At most SNAPSHOT_CHUNK events of these kinds, or null when any is malformed. */
function parseEvents(v: unknown, kinds: readonly SyncKind[]): RemoteEvent[] | null {
  if (!Array.isArray(v) || v.length > SNAPSHOT_CHUNK) return null;
  const out: RemoteEvent[] = [];
  for (const item of v) {
    const r = parseEvent(item, kinds);
    if (r === null) return null;
    out.push(r);
  }
  return out;
}

function parseEvent(v: unknown, kinds: readonly SyncKind[]): RemoteEvent | null {
  const r = asRecord(v);
  const e = asRecord(r?.['event']);
  if (r === null || e === null) return null;
  const registerId = r['registerId'];
  const { seq, hlc, entityId, sig } = e;
  const kind = kinds.find((k) => k === e['kind']);
  const payload = asRecord(e['payload']);
  if (typeof registerId !== 'string' || !isUuid(registerId) || !isCount(seq) || seq < 1 || !isText(hlc, MAX_ID)) return null;
  if (kind === undefined || !isText(entityId, MAX_ID) || !isText(sig, MAX_SIG) || payload === null) return null;
  return { registerId: registerId.toLowerCase(), event: { seq, hlc, kind, entityId, payload, sig } };
}
