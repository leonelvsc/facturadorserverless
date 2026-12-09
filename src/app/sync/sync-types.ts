import type { IvaTreatment } from '../domain/afip-codes';
import type { Cents } from '../domain/money';

/**
 * Shared contract of the multi-register sync. The local log
 * (SyncRepo), the encryption (sync-crypto), the mailboxes and the sync engine all speak these types.
 */

/** What a synced event describes. `register` announces a register's name and punto de venta. */
export type SyncKind = 'product' | 'client' | 'invoice' | 'register';

/** The AFIP environment a mailbox belongs to; the demo uses an in-memory mailbox. */
export type SyncEnv = 'demo' | 'homo' | 'prod';

/**
 * What a signal on the mailbox's signals route says: I am online, or a step of a WebRTC negotiation. The lists are
 * runtime values (the transports and the in-memory hubs check against them); this module stays import-free at runtime,
 * so the WebRTC browser test can load it.
 */
export const SIGNAL_KINDS = ['hello', 'offer', 'answer', 'ice'] as const;
export type SignalKind = (typeof SIGNAL_KINDS)[number];

/** Who posts a signal in a pairing room: a member of the group, or the new register joining it. */
export const ROOM_SIDES = ['member', 'joiner'] as const;
export type RoomSide = (typeof ROOM_SIDES)[number];

/** What a signal in a pairing room says: a step of the WebRTC negotiation. */
export const ROOM_SIGNAL_KINDS = ['offer', 'answer', 'ice'] as const;
export type RoomSignalKind = (typeof ROOM_SIGNAL_KINDS)[number];

export const isSignalKind = (v: unknown): v is SignalKind => (SIGNAL_KINDS as readonly unknown[]).includes(v);
export const isRoomSide = (v: unknown): v is RoomSide => (ROOM_SIDES as readonly unknown[]).includes(v);
export const isRoomSignalKind = (v: unknown): v is RoomSignalKind => (ROOM_SIGNAL_KINDS as readonly unknown[]).includes(v);

/** One entry of a register's append-only log. */
export interface SyncEvent {
  /** Position in the writing register's log, from 1, without gaps. */
  seq: number;
  /** Hybrid logical clock: `<15-digit ms>.<6-digit counter>.<register id>`, compared as text. */
  hlc: string;
  kind: SyncKind;
  entityId: string;
  /** The row as JSON (snake_case column names) without its local-only columns; for `register`, RegisterPayload. */
  payload: Record<string, unknown>;
  /**
   * The writing register's proof of all of the above (register-identity.ts). Every event that travels has one; this
   * register's own log does not store it (they are signed when sent), other registers' events keep theirs.
   */
  sig?: string;
}

/** A register that another one replaces, and its own proof that it does (register-identity.ts, handovers). */
export interface Handover {
  id: string;
  proof: string;
}

export interface RegisterPayload {
  name: string;
  /** Null until a register that joined by pairing has chosen its punto de venta. */
  puntoVenta: number | null;
  /**
   * The registers this one replaces: the ids its device used before it turned sync off and on again, each with that
   * register's proof. The other registers drop them from their lists for good, and let this one change their invoices.
   */
  replaces?: Handover[];
}

/**
 * Per register (lowercase id), a seq: how far this register has, or holds, that register's log (SyncRepo.have and
 * SyncRepo.held; spec "Hardening from the literature review").
 */
export type HaveVector = Record<string, number>;

/** The tables the divergence check hashes (spec "Divergence check"). */
export const DIGEST_TABLES = ['product', 'client', 'invoice'] as const;

/**
 * Per synced table, the lowercase hex SHA-256 of its rows' natural keys and clocks, one line each, sorted in collation
 * "C" (SyncRepo.digest). Two registers with the same have vector hold the same data exactly when their digests match.
 */
export type Digest = Record<(typeof DIGEST_TABLES)[number], string>;

/** An encrypted run of one register's events, seqs fromSeq..toSeq inclusive. iv and ct are base64. */
export interface OutgoingBundle {
  registerId: string;
  fromSeq: number;
  toSeq: number;
  iv: string;
  ct: string;
}

/** A bundle as the mailbox returns it: its id (`<registerId>-<fromSeq>-<toSeq>`) and when the server stored it (ISO). */
export interface IncomingBundle extends OutgoingBundle {
  id: string;
  at: string;
}

export interface PullResult {
  bundles: IncomingBundle[];
  /**
   * Pass back as `after` to get the next page. Opaque (the function's is `<seconds>.<nanos>.<id>`; a final page may
   * move it up to a minute ago, with id `-`). The in-memory mailbox answers null for an empty mailbox read without one.
   */
  cursor: string | null;
  more: boolean;
}

/** Where bundles are exchanged: the signed Firestore function, or an in-memory one (tests, demo). */
export interface Mailbox {
  push(bundle: OutgoingBundle): Promise<void>;
  /**
   * The page after `after`. With `overlap` (only meaningful with a cursor) it starts 5 s before the cursor instead, so
   * a bundle committed late is not skipped; the reader drops the bundles it has already seen, by id. A cursor older
   * than the mailbox's retention fails with SyncTransportError `cursor_expired`.
   */
  pull(after: string | null, limit?: number, opts?: { overlap?: boolean }): Promise<PullResult>;
}

/** A product's price and IVA treatment: one value, under one clock (spec "Linked columns merge as one value"). */
export interface PriceValue {
  price: Cents;
  iva: IvaTreatment;
}

/** Two registers changed a product's price concurrently: the value that lost and the one the product kept. */
export interface PriceLoss {
  code: string;
  description: string;
  lost: PriceValue;
  kept: PriceValue;
}

/**
 * An event that could not be applied; it stays recorded as seen and is reported once. A decrypted element may be
 * anything (null, a number, an object with fields of the wrong type): what it did not say validly is null.
 * `price_overwritten` is the exception: the event applied, and `price` says which concurrent price it overwrote or
 * lost to.
 */
export interface SyncConflict {
  registerId: string;
  seq: number | null;
  kind: SyncKind | null;
  entityId: string | null;
  reason: string;
  price?: PriceLoss;
}
