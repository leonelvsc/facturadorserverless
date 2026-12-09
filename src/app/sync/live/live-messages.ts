import { asRecord, isCount, isUuid } from '../../data/convert';
import type { CompanyEnvironment } from '../../data/models';
import type { Cents } from '../../domain/money';
import { parseHaveVector } from '../have-vector';
import { DIGEST_TABLES, type Digest, type HaveVector, type OutgoingBundle } from '../sync-types';
import { LIVE_BATCH } from './ebt';
import { type SnapshotMessage, isSnapshotType, parseSnapshotMessage } from './snapshot';

/**
 * What registers say to each other on a live link (spec "Live link between members", "What flows"): every message is a
 * JSON value, sealed and framed by the link; a `bundle` carries one register's events sealed again, exactly as the
 * mailbox gets them (v2: the bundles key and bundleAadV2). A received value counts only once parseLiveMessage accepts it; anything
 * else is ignored. Never log a message: a status names the register and its takings.
 *
 * Loadable by the WebRTC browser test: no Angular, no PGlite, only relative imports.
 */

/** A register's live state, as the panel shows it (spec "Live panel"); it travels in every `have`. */
export interface LiveStatus {
  name: string;
  puntoVenta: number | null;
  caja: { comprobantes: number; total: Cents; efectivoEnCaja: Cents } | null;
  lastInvoice: { ptoVta: number; nro: number; at: string } | null;
  pending: number;
  environment: CompanyEnvironment;
  visible: boolean;
  version: string;
}

/**
 * Per origin register (lowercase id): `seq` is the coverage (`SyncRepo.have()`, what reconciliation reasons with),
 * `held` the contiguous run of that origin's events this register actually holds (`SyncRepo.held()`, 0 when none; what
 * it can relay), never above `seq`; `want` asks the receiver to send that origin's events (EBT).
 */
export type OriginHave = Record<string, { seq: number; held: number; want: boolean }>;

/**
 * `resync-request` asks the receiver for its snapshot (a register whose mailbox history expired); the snapshot messages
 * (snapshot.ts) carry it. `pair-reject` is a pairing room's only message besides the snapshot: the member refused the
 * new register ("Rechazar"), which then stores nothing (pairing.ts). `digest` is the divergence check: the sender's
 * coverage (`have`, SyncRepo.have) and the digest of its synced tables read with it (SyncRepo.digest); never log it.
 */
export type LiveMessage =
  | { type: 'have'; origins: OriginHave; status: LiveStatus | null }
  | { type: 'ping'; t: number }
  | { type: 'pong'; t: number }
  | { type: 'bundle'; bundle: OutgoingBundle }
  | { type: 'resync-request' }
  | { type: 'pair-reject' }
  | { type: 'digest'; have: HaveVector; tables: Digest }
  | SnapshotMessage;

/** A status name is the register's name (40 characters in Cajas); this leaves room without being unbounded. */
const MAX_NAME = 100;
const MAX_VERSION = 40;
/** An ISO 8601 timestamp is 24 characters; a few more for an offset. */
const MAX_TIMESTAMP = 40;
const MAX_PUNTO_VENTA = 99_999;
const ENVIRONMENTS: readonly unknown[] = ['demo', 'homo', 'prod'] satisfies CompanyEnvironment[];
const BASE64 = /^(?:[A-Za-z0-9+/]{4})+(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$|^(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)$/;

const isMoney = (v: unknown): v is Cents => Number.isSafeInteger(v);
const isPuntoVenta = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 1 && (v as number) <= MAX_PUNTO_VENTA;
const isText = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max;
const isTimestamp = (v: unknown): v is string => isText(v, MAX_TIMESTAMP) && !Number.isNaN(Date.parse(v));
const isBase64 = (v: unknown): v is string => typeof v === 'string' && BASE64.test(v);
/** A SHA-256 as SyncRepo.digest writes it: 64 lowercase hex characters. */
const SHA256_HEX = /^[0-9a-f]{64}$/;

/** The origins of a `have`, keys in lower case, or null when any key or entry is malformed. */
function parseOrigins(v: unknown): OriginHave | null {
  const o = asRecord(v);
  if (o === null) return null;
  const out: OriginHave = {};
  for (const [key, value] of Object.entries(o)) {
    const e = asRecord(value);
    if (!isUuid(key) || e === null) return null;
    const { seq, held, want } = e;
    if (!isCount(seq) || !isCount(held) || held > seq || typeof want !== 'boolean') return null;
    const origin = key.toLowerCase();
    if (Object.hasOwn(out, origin)) return null;
    out[origin] = { seq, held, want };
  }
  return out;
}

/** A digest's tables, reduced to the known ones, or null when any is missing or not a lowercase hex SHA-256. */
function parseTables(v: unknown): Digest | null {
  const o = asRecord(v);
  if (o === null) return null;
  const out: Partial<Digest> = {};
  for (const table of DIGEST_TABLES) {
    const hash = o[table];
    if (typeof hash !== 'string' || !SHA256_HEX.test(hash)) return null;
    out[table] = hash;
  }
  return out as Digest;
}

function parseCaja(v: unknown): LiveStatus['caja'] | undefined {
  if (v === null) return null;
  const c = asRecord(v);
  if (c === null) return undefined;
  const { comprobantes, total, efectivoEnCaja } = c;
  return isCount(comprobantes) && isMoney(total) && isMoney(efectivoEnCaja) ? { comprobantes, total, efectivoEnCaja } : undefined;
}

function parseLastInvoice(v: unknown): LiveStatus['lastInvoice'] | undefined {
  if (v === null) return null;
  const i = asRecord(v);
  if (i === null) return undefined;
  const { ptoVta, nro, at } = i;
  return isPuntoVenta(ptoVta) && isCount(nro) && nro >= 1 && isTimestamp(at) ? { ptoVta, nro, at } : undefined;
}

/**
 * A bundle's routing fields, the register in lower case, or null: one register's events fromSeq..toSeq (1 or more, at
 * most LIVE_BATCH), iv and ct non-empty base64. Whether it opens is for the receiver (bundles key, bundleAadV2).
 */
function parseBundle(v: unknown): OutgoingBundle | null {
  const b = asRecord(v);
  if (b === null) return null;
  const { registerId, fromSeq, toSeq, iv, ct } = b;
  if (typeof registerId !== 'string' || !isUuid(registerId) || !isCount(fromSeq) || !isCount(toSeq)) return null;
  if (fromSeq < 1 || toSeq < fromSeq || toSeq - fromSeq >= LIVE_BATCH || !isBase64(iv) || !isBase64(ct)) return null;
  return { registerId: registerId.toLowerCase(), fromSeq, toSeq, iv, ct };
}

/** A status, reduced to its known fields, or null when any field is missing or malformed. */
export function parseLiveStatus(v: unknown): LiveStatus | null {
  const s = asRecord(v);
  if (s === null) return null;
  const { name, puntoVenta, pending, environment, visible, version } = s;
  const caja = parseCaja(s['caja']);
  const lastInvoice = parseLastInvoice(s['lastInvoice']);
  if (
    !isText(name, MAX_NAME) ||
    !(puntoVenta === null || isPuntoVenta(puntoVenta)) ||
    caja === undefined ||
    lastInvoice === undefined ||
    !isCount(pending) ||
    !ENVIRONMENTS.includes(environment) ||
    typeof visible !== 'boolean' ||
    !isText(version, MAX_VERSION)
  ) {
    return null;
  }
  return { name, puntoVenta, caja, lastInvoice, pending, environment: environment as CompanyEnvironment, visible, version };
}

/**
 * A received value as a live message, or null. Strict shapes: a known `type`; every origin a uuid with `seq` and `held`
 * safe integers ≥ 0, `held` ≤ `seq`, and a boolean `want`; a `have`'s `status` present, null or a well-formed status;
 * `t` a safe integer ≥ 0; a `bundle` as parseBundle says; a `digest`'s `have` a vector of uuids to safe integers ≥ 0
 * and each of its three tables 64 lowercase hex characters; the snapshot messages as parseSnapshotMessage says. Unknown
 * fields are dropped.
 */
export function parseLiveMessage(v: unknown): LiveMessage | null {
  const o = asRecord(v);
  if (o === null) return null;
  const type = o['type'];
  switch (type) {
    case 'have': {
      const origins = parseOrigins(o['origins']);
      if (origins === null || !('status' in o)) return null;
      if (o['status'] === null) return { type: 'have', origins, status: null };
      const status = parseLiveStatus(o['status']);
      return status === null ? null : { type: 'have', origins, status };
    }
    case 'ping':
    case 'pong': {
      const t = o['t'];
      return isCount(t) ? { type, t } : null;
    }
    case 'bundle': {
      const bundle = parseBundle(o['bundle']);
      return bundle === null ? null : { type, bundle };
    }
    case 'resync-request':
    case 'pair-reject':
      return { type };
    case 'digest': {
      const have = parseHaveVector(o['have']);
      const tables = parseTables(o['tables']);
      return have === null || tables === null ? null : { type, have, tables };
    }
    default:
      return isSnapshotType(type) ? parseSnapshotMessage(o) : null;
  }
}
