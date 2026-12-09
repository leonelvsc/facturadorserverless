import { InjectionToken, Service, Signal, computed, effect, inject, signal, untracked } from '@angular/core';
import { type Source, tr } from '../core/i18n/tr';
import type { ServerClock } from './server-clock';
import { SERVER_CLOCK } from './server-clock-token';
import type { RelaySigner } from '../afip/relay-signature';
import { KEY_STORE } from '../core/key-store-token';
import { WorkspaceService } from '../core/workspace';
import { workspaceRelaySigner } from '../core/workspace-signer';
import { Database, inTransaction } from '../data/database';
import type { Company, Workspace } from '../data/models';
import { SettingsRepo } from '../data/repos/settings-repo';
import { type ApplyResult, PV_PENDING_SETTING, type SyncRegister, SyncRepo, type SyncState } from '../data/repos/sync-repo';
import { formatCuit } from '../domain/cuit';
import { demoMailbox } from './demo-register';
import { errorSummary } from './error-summary';
import type { LivePeerView } from './live/live-service';
import { cursorToStore, pullStart, retentionFloorCursor } from './mailbox-cursor';
import { RelayMailbox } from './relay-mailbox';
import { type RegisterIdentity, badSignature, generateRegisterIdentity, handovers, isSignedId, signEvents, verifyEvents } from './register-identity';
import { BundleDecryptError, decryptBundle, encryptBundle, generateGroupKey, keyFromPairingCode, pairingCode } from './sync-crypto';
import { SyncKeyStore } from './sync-key-store';
import { type SyncKeys, bundleAadV2, deriveSyncKeys } from './sync-keys';
import type { Handover, Mailbox, PullResult, SyncConflict, SyncEnv, SyncEvent } from './sync-types';
import { SyncTransportError } from './transport-error';

/** At most this many events per pushed bundle. */
export const PUSH_BATCH = 500;
/** The leader tab runs a cycle this often while its page is visible and online; a visible other tab asks as often. */
export const SYNC_INTERVAL_MS = 30_000;
/** Automatic runs (timer, page shown again, connection back, another tab's timer) skip a cycle that ended this recently. */
export const SYNC_MIN_GAP_MS = 20_000;
/** The longest register name (the "Cajas" form says the same). */
export const MAX_REGISTER_NAME = 40;
/** The `setting` that remembers which mailbox (environment and CUIT) sync was turned on for. */
export const MAILBOX_SETTING = 'sync.mailbox';
/** Conflicts kept for the "Cajas" page (the newest ones). */
const MAX_CONFLICTS = 100;
/** Bundle ids the service remembers between cycles (the newest ones), so an overlap pull does not decrypt them again. */
export const SEEN_BUNDLES = 500;

export type SyncStatus = 'off' | 'idle' | 'syncing' | 'error';

/**
 * What a register with sync on still waits for before it syncs (derived, never stored): its certificate (the mailbox and
 * the signals route need it), then the punto de venta a pairing left pending (PV_PENDING_SETTING). Only in the real
 * workspace; null otherwise, and while sync is off.
 */
export type SyncWaiting = 'certificate' | 'punto_venta' | null;

/** Where this device's sync keys live (SyncKeyStore, IndexedDB `facturador-sync-keys`): each workspace's group key, and the key of every register id it has used. */
export interface GroupKeyStore {
  get(workspace: string): Promise<CryptoKey | null>;
  put(workspace: string, key: CryptoKey): Promise<void>;
  delete(workspace: string): Promise<void>;
  getIdentity(registerId: string): Promise<RegisterIdentity | null>;
  putIdentity(identity: RegisterIdentity): Promise<void>;
}

export const SYNC_KEY_STORE = new InjectionToken<GroupKeyStore>('SYNC_KEY_STORE', {
  providedIn: 'root',
  factory: () => new SyncKeyStore(),
});

/** What a mailbox is built for: the workspace, its AFIP environment and CUIT, its group key and its signer. */
export interface MailboxTarget {
  workspace: Workspace;
  env: SyncEnv;
  cuit: string;
  /** This register's punto de venta (the demo's simulated register takes the next one). */
  puntoVenta: number;
  key: CryptoKey;
  signer: () => Promise<RelaySigner | null>;
}

export type MailboxFactory = (t: MailboxTarget) => Mailbox | Promise<Mailbox>;

/** The demo workspace gets an in-memory mailbox seeded with its simulated register; the real one the function. */
export function defaultMailbox(t: MailboxTarget, serverClock?: ServerClock): Mailbox | Promise<Mailbox> {
  if (t.workspace === 'demo') return demoMailbox(t.key, t.cuit, t.puntoVenta);
  if (t.env === 'demo') throw new SyncPausedError(tr(DEMO_IN_REAL_PAUSED));
  return new RelayMailbox({ env: t.env, cuit: t.cuit, signer: t.signer, serverClock });
}

export const SYNC_MAILBOX = new InjectionToken<MailboxFactory>('SYNC_MAILBOX', {
  providedIn: 'root',
  factory: () => {
    const clock = inject(SERVER_CLOCK);
    return (t) => defaultMailbox(t, clock);
  },
});

/** What every tab shows; the leader tab sends it to the others after each cycle. */
export interface SyncSnapshot {
  on: boolean;
  syncing: boolean;
  lastSyncAt: string | null;
  pending: number;
  lastError: string | null;
  conflicts: SyncConflict[];
  registers: SyncRegister[];
  undecryptable: number;
  unsigned: number;
  historyExpired: boolean;
  waiting: SyncWaiting;
  paused: boolean;
}

/**
 * Messages between the tabs of one workspace (BroadcastChannel `facturador-sync-<workspace>`). A tab that is not the
 * database leader sends `request` (with an id when it waits for the answer; `explicit` for a button or turning sync
 * on, which run even when a cycle just ended; `fresh` when the log has just changed, so a cycle already running does
 * not count). The leader answers with `status`, listing the request ids that cycle served. The leader's LiveService
 * sends `live` (the live mesh's view of the registers, and whether this register's clock is off) on its own instance of
 * the channel; SyncService ignores it.
 */
export type SyncMessage =
  | { kind: 'request'; id: string | null; explicit: boolean; fresh: boolean }
  | { kind: 'status'; snapshot: SyncSnapshot; answered: string[] }
  | { kind: 'live'; peers: LivePeerView[]; clockOff: boolean };

export interface SyncChannel {
  postMessage(message: SyncMessage): void;
  close(): void;
  onmessage: ((e: { data: SyncMessage }) => void) | null;
}

export type SyncChannelFactory = (name: string) => SyncChannel | null;

export const SYNC_CHANNEL = new InjectionToken<SyncChannelFactory>('SYNC_CHANNEL', {
  providedIn: 'root',
  factory: () => (name) => (typeof BroadcastChannel === 'undefined' ? null : (new BroadcastChannel(name) as unknown as SyncChannel)),
});

/** How long a tab waits for the leader to answer a request before it just re-reads the database. */
export const SYNC_REQUEST_TIMEOUT_MS = new InjectionToken<number>('SYNC_REQUEST_TIMEOUT_MS', {
  providedIn: 'root',
  factory: () => 30_000,
});

/**
 * The workspace changed (or closed) while a cycle was running, or sync was turned off or on again as another register
 * (in another tab, say): what is left of the cycle is dropped.
 */
export class SyncCancelledError extends Error {
  constructor() {
    super('The sync cycle was cancelled');
    this.name = 'SyncCancelledError';
  }
}

/** Sync cannot be turned on as asked; the message says why, in Spanish. */
export class SyncSetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SyncSetupError';
  }
}

/** Sync is on but must not run as things are (the message, in Spanish, says what to change). */
export class SyncPausedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SyncPausedError';
  }
}

/** Sync is on but this device lost this register's key (its sync keys were deleted, its database was not). */
export class MissingRegisterKeyError extends Error {
  constructor() {
    super(tr('Este dispositivo no tiene la clave con la que esta caja firma sus cambios. Usá «{0}» y activala de nuevo.', tr(TURN_OFF_LABEL)));
    this.name = 'MissingRegisterKeyError';
  }
}

/** Sync is on but this device has no group key for the workspace. */
export class MissingGroupKeyError extends Error {
  constructor() {
    super(tr('Este dispositivo no tiene la clave del grupo de cajas, así que no puede leer ni enviar cambios.'));
    this.name = 'MissingGroupKeyError';
  }
}

const GENERIC_ERROR = 'No se pudo sincronizar. Se vuelve a intentar sola en unos segundos; si sigue pasando, recargá la página.';
const DEMO_IN_REAL =
  'La empresa de este espacio de trabajo está en modo demo. Elegí Homologación o Producción en Configuración para sincronizar las cajas.';
const DEMO_IN_REAL_PAUSED =
  'La sincronización está en pausa: la empresa de este espacio de trabajo está en modo demo. Elegí Homologación o Producción en Configuración para seguir sincronizando.';
const WORKSPACE_CHANGED = 'Cambiaste de espacio de trabajo mientras se activaba la sincronización. Volvé a intentarlo.';
const WORKSPACE_CHANGED_OFF = 'Cambiaste de espacio de trabajo mientras se desactivaba la sincronización. Volvé a intentarlo.';
/** The "Cajas" button that turns sync off (the paused message points to it). */
export const TURN_OFF_LABEL = 'Desactivar sincronización en esta caja';
const ENV_NAME: Record<SyncEnv, Source> = { demo: 'la demo', homo: 'Homologación', prod: 'Producción' };

/** The Web Lock held while a workspace's group key is stored and sync turned on (SyncService.storingGroupKey). */
const groupKeyLock = (ws: Workspace): string => `facturador-group-key-${ws}`;

/** The mailbox sync was turned on for. */
interface MailboxIdentity {
  env: SyncEnv;
  cuit: string;
}

function isMailboxIdentity(v: unknown): v is MailboxIdentity {
  if (typeof v !== 'object' || v === null) return false;
  const o = v as Record<string, unknown>;
  return (o['env'] === 'demo' || o['env'] === 'homo' || o['env'] === 'prod') && typeof o['cuit'] === 'string';
}

function mailboxChanged(was: MailboxIdentity): string {
  return tr('La sincronización está en pausa: el entorno o el CUIT de la empresa cambió desde que la activaste. Para seguir sincronizando con este grupo, volvé a {0} con el CUIT {1}. Para sincronizar con el entorno o el CUIT nuevos, usá «{2}» y activala de nuevo.', tr(ENV_NAME[was.env]), formatCuit(was.cuit), tr(TURN_OFF_LABEL));
}

export interface CycleTarget {
  env: SyncEnv;
  cuit: string;
  puntoVenta: number;
  /** The keys derived from the group key (deriveSyncKeys): bundles are sealed with `keys.bundles`. */
  keys: SyncKeys;
  /** This register's key: its pushed events are signed with it. */
  identity: RegisterIdentity;
}

export interface CycleResult {
  /** Own events pushed. */
  pushed: number;
  /** Remote events recorded and applied. */
  applied: number;
  /** Remote events already known. */
  skipped: number;
  conflicts: SyncConflict[];
  /** Bundles of other registers that did not open (another group under the same CUIT, or damaged). */
  undecryptable: number;
  /**
   * Bundles that a register on the version before signatures wrote after this one had its key, and after the last
   * register to join: skipped.
   */
  unsigned: number;
  /** Remote events stamped too far ahead of local time, left in sync_quarantine. */
  quarantined: number;
}

/**
 * One sync cycle (spec "Sync engine and UI"): announce this register if its name or punto de venta changed, apply the
 * quarantined events whose time has come (SyncRepo.releaseQuarantine), push the pending own events, signed, in bundles of
 * at most PUSH_BATCH (`t.keys.bundles`, bundleAadV2; a bundle the server refuses as too large, 413, is pushed
 * again as its first half, down to a single event, and the smaller size holds for the rest of the cycle), then pull
 * pages until `more` is false, decrypting, verifying and applying each other register's bundle, then, once per page,
 * recording for each register the latest server time of its applied bundles as when it was last seen (SyncRepo.markSeen:
 * one save per register per page, not per bundle), and saving the cursor after every page, whatever the page held
 * (conflicts and refused bundles included), so no page is fetched twice. Skipped without decrypting:
 * - own bundles: this register's, and those of the ids this device used before turning sync off and on again;
 * - bundles under an id from before signatures, which no one can sign for. Their devices send their data again under an
 *   id of their own once they update; one written after this register got its key means a device has not (`unsigned`).
 * A bundle with any event that its register did not sign is refused whole, as one `bad_signature` conflict.
 *
 * Pulls (spec "Pull with overlap", "Expired history is said, not silent"):
 * - The first pull starts from the stored cursor as pullStart resolves it (a cursor migration 4 marked becomes the
 *   retention floor when newer than it) and, when there is one, asks for overlap: it starts 5 s before the cursor, so
 *   a bundle committed late is not skipped. The pages after it are plain. While a re-read from a marked cursor has not
 *   reached the cursor it marks, the mark is what is saved after each page (cursorToStore).
 * - A bundle whose id is in `opts.seen` is skipped without decrypting. Every other register's bundle the cycle handles
 *   (applied, or counted as undecryptable) is added to it; the caller decides how many to keep.
 * - A 410 `cursor_expired` marks this register as needing a resync and moves its cursor to the retention floor of now
 *   (SyncRepo.markHistoryExpired), then ends the cycle without an error. The next cycles pull from there as usual, so
 *   what the mailbox still holds keeps arriving; the mark (Cajas' note) stays until a snapshot clears it.
 *
 * `alive` is checked after every step; when it turns false the cycle stops with SyncCancelledError. Every read and
 * write of the log is keyed by the register id the cycle started with: once sync was turned off, or on again as
 * another register, they do nothing and the cycle stops with SyncCancelledError too.
 */
export async function syncCycle(
  repo: SyncRepo,
  mailbox: Mailbox,
  t: CycleTarget,
  opts: { alive?: () => boolean; now?: () => Date; seen?: Set<string> } = {},
): Promise<CycleResult> {
  const alive = opts.alive ?? (() => true);
  const now = opts.now ?? (() => new Date());
  const seen = opts.seen ?? new Set<string>();
  const step = async <T>(p: Promise<T>): Promise<T> => {
    const v = await p;
    if (!alive()) throw new SyncCancelledError();
    return v;
  };
  const result: CycleResult = { pushed: 0, applied: 0, skipped: 0, conflicts: [], undecryptable: 0, quarantined: 0, unsigned: 0 };
  const add = (r: ApplyResult) => {
    result.applied += r.applied;
    result.skipped += r.skipped;
    result.conflicts.push(...r.conflicts);
    result.quarantined += r.quarantined;
  };
  const state = await step(repo.state());
  if (!state) return result;
  const self = state.registerId;
  const own = new Set([self, ...(await step(repo.formerRegisterIds()))].map((id) => id.toLowerCase()));
  /** A keyed write that did nothing: sync is off now, or on as another register. */
  const stillThisRegister = (written: boolean) => {
    if (!written) throw new SyncCancelledError();
  };
  await step(repo.announce(state.registerName, t.puntoVenta, self));
  add(await step(repo.releaseQuarantine(t.puntoVenta, now(), self)));

  /** When this register got its id, in ms: the time of its first announcement. */
  let since: number | null = null;
  const signsSince = async (): Promise<number> => (since ??= Number((await step(repo.eventsFrom(self, 0, 1)))[0]?.hlc.slice(0, 15) ?? 0));

  let batch = PUSH_BATCH;
  for (;;) {
    const page = await step(repo.pending(batch, self));
    if (!page) break;
    const aad = bundleAadV2(t.env, t.cuit, self, page.fromSeq, page.toSeq);
    const sealed = await step(encryptBundle(t.keys.bundles, aad, await step(signEvents(t.identity, page.events))));
    try {
      await step(mailbox.push({ registerId: self, fromSeq: page.fromSeq, toSeq: page.toSeq, ...sealed }));
    } catch (e) {
      if (!(e instanceof SyncTransportError && e.kind === 'too_large' && page.events.length > 1)) throw e;
      batch = Math.max(1, Math.floor(page.events.length / 2));
      continue;
    }
    stillThisRegister(await step(repo.markPushed(self, page.toSeq)));
    result.pushed += page.events.length;
  }

  let cursor = pullStart(state.pullCursor, now());
  let overlap = cursor !== null;
  for (;;) {
    let page: PullResult;
    try {
      page = await step(mailbox.pull(cursor, undefined, overlap ? { overlap } : undefined));
    } catch (e) {
      if (!(e instanceof SyncTransportError && e.kind === 'cursor_expired')) throw e;
      stillThisRegister(await step(repo.markHistoryExpired(self, retentionFloorCursor(now()))));
      return result;
    }
    /** Per other register, the latest server time of its bundles applied from this page. */
    const lastSeen = new Map<string, Date>();
    for (const b of page.bundles) {
      const from = b.registerId.toLowerCase();
      if (own.has(from) || seen.has(b.id)) continue;
      const at = new Date(b.at);
      if (!isSignedId(from)) {
        if (at.getTime() > (await signsSince())) result.unsigned++;
        seen.add(b.id);
        continue;
      }
      let events: SyncEvent[];
      try {
        events = await step(decryptBundle(t.keys.bundles, bundleAadV2(t.env, t.cuit, b.registerId, b.fromSeq, b.toSeq), b));
      } catch (e) {
        if (!(e instanceof BundleDecryptError)) throw e;
        result.undecryptable++;
        seen.add(b.id);
        continue;
      }
      if (!(await step(verifyEvents(from, events)))) {
        result.conflicts.push(badSignature(from, b.fromSeq));
        seen.add(b.id);
        continue;
      }
      add(await step(repo.applyRemote(b.registerId, events, t.puntoVenta, self)));
      // A register's first bundle: the one that had not updated did so after writing those.
      if (b.fromSeq === 1) result.unsigned = 0;
      const known = lastSeen.get(from);
      if (!Number.isNaN(at.getTime()) && (known === undefined || at > known)) lastSeen.set(from, at);
      seen.add(b.id);
    }
    // One save per register per page, not one per bundle (a re-read of 179 days holds thousands).
    for (const [from, at] of lastSeen) {
      if (!own.has(from)) stillThisRegister(await step(repo.markSeen(from, at, self)));
    }
    stillThisRegister(await step(repo.setCursor(self, cursorToStore(state.pullCursor, page.cursor), now())));
    // A server that answers `more` without moving the cursor would otherwise keep this loop going forever. An overlap
    // page may end at the cursor it started from (it re-read up to a page of bundles before it): the plain pull after
    // it moves on.
    const stuck = page.cursor === null || (!overlap && page.cursor === cursor);
    cursor = page.cursor;
    overlap = false;
    if (!page.more || stuck) break;
  }
  return result;
}

/** Spanish text for a failed cycle: the app's own message, or a generic one (never an internal detail). */
function cycleErrorMessage(e: unknown): string {
  return isExpected(e) ? e.message : tr(GENERIC_ERROR);
}

/** A failure the app words itself: its message is for the cashier, and there is nothing to log. */
function isExpected(e: unknown): e is Error {
  return e instanceof SyncTransportError || e instanceof MissingGroupKeyError || e instanceof MissingRegisterKeyError || e instanceof SyncPausedError;
}

/** Sync was turned off (in another tab, say) while a cycle ran: that cycle's failure is not worth reporting. */
async function turnedOff(repo: SyncRepo): Promise<boolean> {
  try {
    return (await repo.state()) === null;
  } catch {
    return false;
  }
}

interface Run {
  generation: number;
  done: Promise<void>;
  /** Ids of other tabs' requests this cycle answers. */
  answers: string[];
}

/**
 * The multi-register sync of the active workspace: turns it on (creating a group or joining one with a pairing code),
 * shows the pairing code, and runs the cycle. Only the database leader tab runs cycles, one at a time: every
 * SYNC_INTERVAL_MS while its page is visible and online, on startup, when its page is shown again or the connection
 * comes back, and whenever another tab asks. The other tabs ask (their button, turning sync on, and every
 * SYNC_INTERVAL_MS while they are visible) and show the state the leader sends after each cycle. Changing the
 * workspace stops all of it.
 */
@Service()
export class SyncService {
  private readonly db = inject(Database);
  private readonly workspace = inject(WorkspaceService);
  private readonly keyStore = inject(KEY_STORE);
  private readonly serverClock = inject(SERVER_CLOCK);
  private readonly groupKeys = inject(SYNC_KEY_STORE);
  private readonly mailboxFactory = inject(SYNC_MAILBOX);
  private readonly channelFactory = inject(SYNC_CHANNEL);
  private readonly requestTimeoutMs = inject(SYNC_REQUEST_TIMEOUT_MS);

  private readonly onState = signal(false);
  private readonly syncingState = signal(false);
  private readonly lastSyncState = signal<string | null>(null);
  private readonly pendingState = signal(0);
  private readonly errorState = signal<string | null>(null);
  private readonly conflictsState = signal<SyncConflict[]>([]);
  private readonly registersState = signal<SyncRegister[]>([]);
  private readonly undecryptableState = signal(0);
  private readonly unsignedState = signal(0);
  private readonly historyExpiredState = signal(false);
  private readonly waitingState = signal<SyncWaiting>(null);
  private readonly pausedState = signal(false);

  readonly status: Signal<SyncStatus> = computed(() => {
    if (!this.onState()) return 'off';
    if (this.syncingState()) return 'syncing';
    return this.errorState() ? 'error' : 'idle';
  });
  /** ISO time of the last completed pull. */
  readonly lastSyncAt: Signal<string | null> = this.lastSyncState.asReadonly();
  /** Own changes not in the mailbox yet. */
  readonly pending: Signal<number> = this.pendingState.asReadonly();
  readonly lastError: Signal<string | null> = this.errorState.asReadonly();
  /** Other registers' events that could not be applied in this session (each is reported once). */
  readonly conflicts: Signal<SyncConflict[]> = this.conflictsState.asReadonly();
  /** The group's registers, this one first. */
  readonly registers: Signal<SyncRegister[]> = this.registersState.asReadonly();
  /** Bundles skipped in this session because they did not decrypt with the group key. */
  readonly undecryptable: Signal<number> = this.undecryptableState.asReadonly();
  /**
   * Bundles skipped in this session because a register still on the version before signatures wrote them; 0 again once
   * a register joins the list (it updated). Cajas says to open Facturador there.
   */
  readonly unsigned: Signal<number> = this.unsignedState.asReadonly();
  /**
   * The mailbox no longer holds every change this register is missing (SyncState.resyncNeeded): Cajas shows
   * HISTORY_EXPIRED until another register of the group resyncs it.
   */
  readonly historyExpired: Signal<boolean> = this.historyExpiredState.asReadonly();
  /**
   * In the real workspace with sync on: `certificate` while the workspace has none, else `punto_venta` while a pairing's
   * mark waits for the cashier's choice; null otherwise. While it waits no cycle runs (and shows no error), and the live
   * mesh does not run; Cajas says what it waits for.
   */
  readonly waiting: Signal<SyncWaiting> = this.waitingState.asReadonly();
  /**
   * Sync is on but paused: the real workspace's company is in demo mode, or its environment or CUIT is no longer the
   * mailbox's sync was turned on for (the cycle's error says what to change).
   */
  readonly paused: Signal<boolean> = this.pausedState.asReadonly();
  /** Only the database leader tab runs the cycle; the others ask it. */
  readonly leader: Signal<boolean> = this.db.isLeader;

  /** Bumped whenever the workspace or its database changes: older cycles, reads and messages are dropped. */
  private generation = 0;
  /** storingGroupKey calls running in this tab. */
  private storing = 0;
  private channel: SyncChannel | null = null;
  private running: Run | null = null;
  /** A cycle to run right after the one in flight, because the log changed after that one read it. */
  private queued: Run | null = null;
  private lastCycleEndedAt: number | null = null;
  /**
   * The mailbox of the current workspace, environment, CUIT and register, and the ids of the bundles cycles handled
   * from it (the newest SEEN_BUNDLES, oldest first): an overlap pull re-reads them, and they are skipped without
   * decrypting. Both go whenever the mailbox would change (another workspace, sync turned off or on again).
   */
  private mailbox: { id: string; box: Mailbox; seen: Set<string> } | null = null;
  /** Requests this tab sent and waits for, by id. */
  private readonly waiters = new Map<string, (answered: boolean) => void>();
  /**
   * The keys derived from each group key, derived once per key object. SyncKeyStore (IndexedDB) returns a new CryptoKey
   * on every read, so in the app each cycle derives them again; that costs well under a millisecond.
   */
  private readonly derived = new WeakMap<CryptoKey, Promise<SyncKeys>>();

  constructor() {
    effect((onCleanup) => {
      const ws = this.workspace.current();
      const ready = this.db.ready();
      untracked(() => this.reset());
      if (!ws || !ready) return;
      const generation = this.generation;
      const channel = this.channelFactory(`facturador-sync-${ws}`);
      if (channel) channel.onmessage = (e) => this.onMessage(generation, e.data);
      this.channel = channel;
      const auto = () => this.auto(generation);
      const onVisibility = () => {
        if (document.visibilityState === 'visible') auto();
      };
      const timer = setInterval(auto, SYNC_INTERVAL_MS);
      document.addEventListener('visibilitychange', onVisibility);
      window.addEventListener('online', auto);
      untracked(() => {
        void this.refresh();
        auto();
      });
      onCleanup(() => {
        clearInterval(timer);
        document.removeEventListener('visibilitychange', onVisibility);
        window.removeEventListener('online', auto);
        if (this.channel === channel) this.channel = null;
        channel?.close();
      });
    });
    // A company change (punto de venta, CUIT, a demo reset) is announced on the next cycle; show the state now.
    effect(() => {
      this.workspace.company();
      untracked(() => void this.refresh());
    });
  }

  /**
   * Turns sync on for the active workspace: a new group key (create) or the one in `joinCode` (join), stored in
   * SyncKeyStore with a new register's key (newRegister), then, in one transaction, the mailbox it is for (environment
   * and CUIT) and this register's log (SyncRepo.enable, with no punto de venta while a pairing's PV_PENDING_SETTING waits for the cashier's choice), then
   * a first cycle. A bad code (PairingCodeError) or a SyncSetupError turns nothing on, and so does a workspace change
   * while it runs.
   */
  async turnOn(name: string, joinCode?: string): Promise<void> {
    const ws = this.workspace.current();
    const company = this.workspace.company();
    const generation = this.generation;
    if (!ws || !company) throw new SyncSetupError(tr('Completá los datos de la empresa en Configuración antes de sincronizar las cajas.'));
    if (ws !== 'demo' && company.environment === 'demo') throw new SyncSetupError(tr(DEMO_IN_REAL));
    const registerName = name.trim();
    if (!registerName) throw new SyncSetupError(tr('Ingresá el nombre de esta caja.'));
    if (registerName.length > MAX_REGISTER_NAME) {
      throw new SyncSetupError(tr('El nombre de la caja puede tener hasta {0} caracteres.', MAX_REGISTER_NAME));
    }
    const stillHere = () => {
      if (generation !== this.generation || this.workspace.current() !== ws) throw new SyncSetupError(tr(WORKSPACE_CHANGED));
    };
    const repo = new SyncRepo(this.db);
    const on = await repo.state();
    stillHere();
    if (on) throw new SyncSetupError(tr('La sincronización ya está activada en esta caja.'));
    const key = joinCode === undefined ? await generateGroupKey() : await keyFromPairingCode(joinCode);
    const as = await this.newRegister(await repo.formerRegisterIds());
    stillHere();
    const identity: MailboxIdentity = { env: company.environment, cuit: company.cuit };
    await this.storingGroupKey(ws, async () => {
      await this.groupKeys.put(ws, key);
      stillHere();
      await this.db.save(async (tx) => {
        const t = inTransaction(tx);
        const settings = new SettingsRepo(t);
        await settings.set(MAILBOX_SETTING, identity);
        // A pairing's placeholder punto de venta (the company row needs one) is never announced.
        const pending = (await settings.get<unknown>(PV_PENDING_SETTING)) !== null;
        await new SyncRepo(t).enable(registerName, pending ? null : company.puntoVenta, company.environment, as);
      });
    });
    this.mailbox = null;
    this.errorState.set(null);
    this.conflictsState.set([]);
    this.undecryptableState.set(0);
    this.unsignedState.set(0);
    await this.refresh();
    // The first cycle must read the log just created: a cycle already running read it before, so it does not count.
    await (this.db.isLeader() ? this.run(true) : this.ask(true, true));
  }

  /**
   * Turns sync off in this register ("Desactivar sincronización en esta caja"): waits for this tab's cycle in
   * flight, then in one transaction deletes the log (SyncRepo.disable) and the mailbox it was on for, then deletes the
   * group key from this device. The register's own key stays: it proves that the next one replaces it. Products, clients and invoices stay as they are (copies keep synced_from, every row
   * its sync_hlc). Afterwards sync can be turned on again, creating a group or joining one; the other tabs are told.
   */
  async turnOff(): Promise<void> {
    const ws = this.workspace.current();
    const generation = this.generation;
    if (!ws || !this.db.ready()) throw new SyncSetupError(tr(WORKSPACE_CHANGED_OFF));
    await this.settled();
    if (generation !== this.generation || this.workspace.current() !== ws) throw new SyncSetupError(tr(WORKSPACE_CHANGED_OFF));
    await this.db.save(async (tx) => {
      const t = inTransaction(tx);
      await new SettingsRepo(t).delete(MAILBOX_SETTING);
      await new SyncRepo(t).disable();
    });
    try {
      await this.groupKeys.delete(ws);
    } catch (e) {
      // Sync is already off; a key left behind is replaced when sync is turned on again.
      console.error('No se pudo borrar la clave del grupo de este dispositivo', errorSummary(e));
    }
    this.mailbox = null;
    await this.refresh();
    // The leader tab tells the others; another tab asks the leader to re-read the state and tell every tab, without
    // waiting for it: sync is already off in the database.
    if (this.db.isLeader()) this.broadcast([]);
    else void this.ask(true, true);
  }

  /**
   * The active workspace's group key and the keys derived from it. Null when no group key is stored for the workspace
   * (or there is no workspace, or it changed meanwhile); that is not the same as sync being off, which SyncRepo.state
   * says. Never log any of it.
   */
  async keyMaterial(): Promise<{ group: CryptoKey; keys: SyncKeys } | null> {
    const ws = this.workspace.current();
    if (!ws) return null;
    const material = await this.keyMaterialFor(ws);
    return this.workspace.current() === ws ? material : null;
  }

  /**
   * A new register to turn sync on as (SyncRepo.enable, reissue): its key is stored on this device, and the keys of the
   * ids it used before (`former`) say that it replaces them. An id from before signatures has no key to say it with.
   */
  async newRegister(former: readonly string[]): Promise<{ registerId: string; replaces: Handover[] }> {
    const identity = await generateRegisterIdentity();
    const keys = await Promise.all(former.map((id) => this.groupKeys.getIdentity(id)));
    const replaces = await handovers(keys.filter((k) => k !== null), identity.id);
    await this.groupKeys.putIdentity(identity);
    return { registerId: identity.id, replaces };
  }

  /** The key register `registerId` signs with. Throws MissingRegisterKeyError when this device does not have it. */
  async identityOf(registerId: string): Promise<RegisterIdentity> {
    const identity = await this.groupKeys.getIdentity(registerId);
    if (identity === null) throw new MissingRegisterKeyError();
    return identity;
  }

  /**
   * Runs `fn`, which stores the workspace's group key and then turns sync on (turnOn, a pairing's join), so that
   * refresh() never takes that key for an orphan meanwhile: in this tab (a counter), and in the others too where Web
   * Locks exist (`facturador-group-key-<workspace>`, which the orphan check only takes when it is free).
   */
  async storingGroupKey<T>(ws: Workspace, fn: () => Promise<T>): Promise<T> {
    this.storing++;
    try {
      const locks = typeof navigator === 'undefined' ? undefined : (navigator.locks as LockManager | undefined);
      return locks ? await locks.request(groupKeyLock(ws), () => fn()) : await fn();
    } finally {
      this.storing--;
    }
  }

  /**
   * "Huella del grupo" (spec "Group fingerprint"): `XXXX-XXXX` from the group key (SyncKeys.fingerprint, HKDF
   * `facturador-fingerprint-v1`), the same on every register that holds that key. Throws MissingGroupKeyError without
   * one (keyMaterial() null).
   */
  async fingerprint(): Promise<string> {
    const material = await this.keyMaterial();
    if (material === null) throw new MissingGroupKeyError();
    return material.keys.fingerprint;
  }

  /** The group key as a pairing code. Only call it when the person asked to see it; never log it. */
  async pairingCode(): Promise<string> {
    const ws = this.workspace.current();
    const key = ws ? await this.groupKeys.get(ws) : null;
    if (!key) throw new MissingGroupKeyError();
    return pairingCode(key);
  }

  /**
   * Runs a cycle now: in the leader tab directly (joining one already running), in another tab by asking the leader
   * and waiting for its answer. Never throws: see lastError.
   */
  syncNow(): Promise<void> {
    if (!this.workspace.current() || !this.db.ready()) return Promise.resolve();
    return this.db.isLeader() ? this.run(false) : this.ask(true, false);
  }

  /**
   * A live apply's result (LiveService, leader tab): its conflicts join the list as a cycle's do, then the state is read
   * again (the registers, the pending count) and sent to the other tabs. A result that changed nothing does neither.
   */
  reportApplied(r: ApplyResult): void {
    // A bundle whose events were all known already changed nothing: nothing to read again or tell the other tabs.
    if (r.applied === 0 && r.quarantined === 0 && r.conflicts.length === 0) return;
    if (r.conflicts.length) this.conflictsState.update((c) => [...c, ...r.conflicts].slice(-MAX_CONFLICTS));
    const generation = this.generation;
    void this.refresh().then(() => {
      if (generation === this.generation) this.broadcast([]);
    });
  }

  /** Re-reads whether sync is on, the last sync, the pending count and the registers. */
  async refresh(): Promise<void> {
    const generation = this.generation;
    const ws = this.workspace.current();
    if (!ws || !this.db.ready()) return;
    const repo = new SyncRepo(this.db);
    try {
      const [state, pending, registers] = await Promise.all([repo.state(), repo.pendingCount(), repo.registers()]);
      const company = this.workspace.company();
      const [waiting, paused]: [SyncWaiting, boolean] = state ? await Promise.all([this.readWaiting(ws), this.readPaused(ws, company)]) : [null, false];
      if (generation !== this.generation || this.workspace.current() !== ws) return;
      this.onState.set(state !== null);
      this.waitingState.set(waiting);
      this.pausedState.set(paused);
      this.lastSyncState.set(state?.lastSyncAt ?? null);
      this.pendingState.set(pending);
      if (registers.length > this.registersState().length) this.unsignedState.set(0);
      this.registersState.set(registers);
      this.historyExpiredState.set(state?.resyncNeeded ?? false);
      if (!state) {
        // Errors, conflicts and undecryptable bundles belong to a sync that is on (sync was turned off since).
        this.errorState.set(null);
        this.conflictsState.set([]);
        this.undecryptableState.set(0);
        this.unsignedState.set(0);
        await this.dropOrphanKey(ws);
      }
    } catch (e) {
      if (generation === this.generation && this.db.ready()) console.error('No se pudo leer el estado de la sincronización', errorSummary(e));
    }
  }

  /**
   * Sync is off, yet a group key is stored (a tab closed between storing the key and turning sync on, or a turnOff
   * whose key deletion failed): it belongs to no sync, so it goes. Never while a key is being stored (storingGroupKey,
   * here or, with Web Locks, in another tab); the state is read again under that guard.
   */
  private async dropOrphanKey(ws: Workspace): Promise<void> {
    if (this.storing > 0) return;
    const drop = async () => {
      if (this.storing > 0 || (await new SyncRepo(this.db).state()) !== null) return;
      if (this.storing > 0 || (await this.groupKeys.get(ws)) === null) return;
      await this.groupKeys.delete(ws);
    };
    const locks = typeof navigator === 'undefined' ? undefined : (navigator.locks as LockManager | undefined);
    if (locks) await locks.request(groupKeyLock(ws), { ifAvailable: true }, async (lock) => (lock ? drop() : undefined));
    else await drop();
  }

  // ------------------------------------------------------------ Scheduling

  /** Timer, startup, page shown again, connection back: the leader runs when due; another tab asks it. */
  private auto(generation: number): void {
    if (generation !== this.generation || document.visibilityState !== 'visible') return;
    if (!this.db.isLeader()) {
      void this.ask(false, false);
      return;
    }
    if (navigator.onLine && this.idle() && this.due()) void this.run(false);
  }

  private idle(): boolean {
    return !(this.running?.generation === this.generation || this.queued?.generation === this.generation);
  }

  private due(): boolean {
    return this.lastCycleEndedAt === null || Date.now() - this.lastCycleEndedAt >= SYNC_MIN_GAP_MS;
  }

  /** Resolves once this tab runs no cycle of the current workspace (the one in flight and the queued one ended). */
  private async settled(): Promise<void> {
    for (;;) {
      const generation = this.generation;
      const pending = [this.queued, this.running].find((r) => r?.generation === generation);
      if (!pending) return;
      await pending.done;
    }
  }

  /**
   * Leader only. Never two cycles at once: a call while one runs joins it, unless `fresh` (the log changed after the
   * running cycle read it), which queues one more right after it. `answer` is a request id to list in the status.
   */
  private run(fresh: boolean, answer: string | null = null): Promise<void> {
    const generation = this.generation;
    const add = (r: Run) => {
      if (answer) r.answers.push(answer);
      return r.done;
    };
    if (this.queued?.generation === generation) return add(this.queued);
    const running = this.running;
    if (running?.generation === generation) {
      if (!fresh) return add(running);
      const queued: Run = { generation, answers: answer ? [answer] : [], done: Promise.resolve() };
      queued.done = running.done.then(() => {
        if (this.queued === queued) this.queued = null;
        if (generation !== this.generation) return;
        return this.start(queued.answers);
      });
      this.queued = queued;
      return queued.done;
    }
    return this.start(answer ? [answer] : []);
  }

  private start(answers: string[]): Promise<void> {
    const generation = this.generation;
    const run: Run = { generation, answers, done: Promise.resolve() };
    run.done = this.runCycle(generation).finally(() => {
      if (this.running === run) this.running = null;
      if (generation !== this.generation) return;
      this.lastCycleEndedAt = Date.now();
      this.broadcast(run.answers);
    });
    this.running = run;
    return run.done;
  }

  // ------------------------------------------------------------ Tabs

  /**
   * Another tab: asks the leader for a cycle. `explicit` (a button, turning sync on) waits for the answer, up to
   * SYNC_REQUEST_TIMEOUT_MS, then re-reads the database; an automatic ask does not wait.
   */
  private ask(explicit: boolean, fresh: boolean): Promise<void> {
    const channel = this.channel;
    if (!channel) return this.refresh();
    if (!explicit) {
      this.post(channel, { kind: 'request', id: null, explicit: false, fresh: false });
      return Promise.resolve();
    }
    const id = crypto.randomUUID();
    return new Promise<boolean>((resolve) => {
      const finish = (answered: boolean) => {
        clearTimeout(timer);
        this.waiters.delete(id);
        resolve(answered);
      };
      const timer = setTimeout(() => finish(false), this.requestTimeoutMs);
      this.waiters.set(id, finish);
      if (!this.post(channel, { kind: 'request', id, explicit, fresh })) finish(false);
    }).then((answered) => (answered ? undefined : this.refresh()));
  }

  private onMessage(generation: number, message: SyncMessage): void {
    if (generation !== this.generation || typeof message !== 'object' || message === null) return;
    if (message.kind === 'request') {
      if (!this.db.isLeader()) return;
      if (message.explicit) {
        void this.run(message.fresh, message.id);
      } else if (navigator.onLine && this.idle() && this.due()) {
        void this.run(false, message.id);
      } else {
        // Nothing to run now: the asking tab still gets the current state.
        this.broadcast(message.id ? [message.id] : []);
      }
    } else if (message.kind === 'status') {
      if (this.db.isLeader()) return;
      this.apply(message.snapshot);
      for (const id of message.answered) this.waiters.get(id)?.(true);
    }
  }

  /** Leader only: sends the state to the other tabs. */
  private broadcast(answered: string[]): void {
    const channel = this.channel;
    if (!channel || !this.db.isLeader()) return;
    this.post(channel, { kind: 'status', snapshot: this.snapshot(), answered });
  }

  private post(channel: SyncChannel, message: SyncMessage): boolean {
    try {
      channel.postMessage(message);
      return true;
    } catch {
      return false; // closed: the workspace is changing
    }
  }

  private snapshot(): SyncSnapshot {
    return {
      on: this.onState(),
      syncing: this.syncingState(),
      lastSyncAt: this.lastSyncState(),
      pending: this.pendingState(),
      lastError: this.errorState(),
      conflicts: this.conflictsState(),
      registers: this.registersState(),
      undecryptable: this.undecryptableState(),
      unsigned: this.unsignedState(),
      historyExpired: this.historyExpiredState(),
      waiting: this.waitingState(),
      paused: this.pausedState(),
    };
  }

  private apply(s: SyncSnapshot): void {
    this.onState.set(s.on);
    this.syncingState.set(s.syncing);
    this.lastSyncState.set(s.lastSyncAt);
    this.pendingState.set(s.pending);
    this.errorState.set(s.lastError);
    this.conflictsState.set(s.conflicts);
    this.registersState.set(s.registers);
    this.undecryptableState.set(s.undecryptable);
    this.unsignedState.set(s.unsigned ?? 0);
    this.historyExpiredState.set(s.historyExpired === true);
    this.waitingState.set(s.waiting === 'certificate' || s.waiting === 'punto_venta' ? s.waiting : null);
    this.pausedState.set(s.paused === true);
  }

  private reset(): void {
    this.generation++;
    this.mailbox = null;
    this.lastCycleEndedAt = null;
    for (const finish of [...this.waiters.values()]) finish(false);
    this.onState.set(false);
    this.syncingState.set(false);
    this.lastSyncState.set(null);
    this.pendingState.set(0);
    this.errorState.set(null);
    this.conflictsState.set([]);
    this.registersState.set([]);
    this.undecryptableState.set(0);
    this.unsignedState.set(0);
    this.historyExpiredState.set(false);
    this.waitingState.set(null);
    this.pausedState.set(false);
  }

  // ------------------------------------------------------------ The cycle

  private async runCycle(generation: number): Promise<void> {
    const ws = this.workspace.current();
    const company = this.workspace.company();
    if (!ws || !company || !this.db.ready()) return;
    if (!this.db.isLeader()) {
      await this.refresh();
      return;
    }
    const alive = () => generation === this.generation && this.workspace.current() === ws && this.db.ready();
    const check = <T>(v: T): T => {
      if (!alive()) throw new SyncCancelledError();
      return v;
    };
    const repo = new SyncRepo(this.db);
    let unsigned = 0;
    try {
      const state = check(await this.signingState(repo));
      const waiting = state ? check(await this.readWaiting(ws)) : null;
      if (waiting !== null) {
        // Not a failure: the register syncs once it has what it waits for (refresh() below shows what).
        this.errorState.set(null);
      } else if (state) {
        this.syncingState.set(true);
        this.broadcast([]);
        if (ws !== 'demo' && company.environment === 'demo') throw new SyncPausedError(tr(DEMO_IN_REAL_PAUSED));
        const box = check(await this.mailboxIdentity(company));
        if (box.env !== company.environment || box.cuit !== company.cuit) throw new SyncPausedError(mailboxChanged(box));
        const material = check(await this.keyMaterialFor(ws));
        if (!material) throw new MissingGroupKeyError();
        const key = material.group;
        const mailbox = check(await this.mailboxFor(ws, company, state.registerId, key));
        const identity = check(await this.identityOf(state.registerId));
        const target: CycleTarget = { env: company.environment, cuit: company.cuit, puntoVenta: company.puntoVenta, keys: material.keys, identity };
        const seen = mailbox.seen;
        let result: CycleResult;
        try {
          // The server's time (ServerClock), so a clock that runs days off still reads the mailbox's retention right.
          result = await syncCycle(repo, mailbox.box, target, { alive, seen, now: () => new Date(this.serverClock.now()) });
        } finally {
          // Only the newest: the oldest ids (first in a Set's order) go.
          for (const id of seen) {
            if (seen.size <= SEEN_BUNDLES) break;
            seen.delete(id);
          }
        }
        this.errorState.set(null);
        if (result.conflicts.length) this.conflictsState.update((c) => [...c, ...result.conflicts].slice(-MAX_CONFLICTS));
        if (result.undecryptable) this.undecryptableState.update((n) => n + result.undecryptable);
        unsigned = result.unsigned;
      }
    } catch (e) {
      if (!(e instanceof SyncCancelledError) && alive() && !(await turnedOff(repo))) {
        this.errorState.set(cycleErrorMessage(e));
        if (!isExpected(e)) console.error('No se pudo sincronizar', errorSummary(e));
      }
    } finally {
      if (generation === this.generation) this.syncingState.set(false);
    }
    if (alive()) await this.refresh();
    // After refresh(), which starts the count again when a register joined the list.
    if (unsigned && generation === this.generation) this.unsignedState.update((n) => n + unsigned);
  }

  /**
   * The sync state, once this register has an id that can sign: one from before signatures gets a key and a new id here
   * (SyncRepo.reissue; spec "Registers from before this"), in the leader tab, before anything else it would do.
   */
  private async signingState(repo: SyncRepo): Promise<SyncState | null> {
    const state = await repo.state();
    if (state === null || isSignedId(state.registerId)) return state;
    await repo.reissue(await this.newRegister(await repo.formerRegisterIds()), state.registerId);
    return repo.state();
  }

  /** What a register with sync on waits for (SyncWaiting), read now: the certificate, then the pairing's mark. */
  private async readWaiting(ws: Workspace): Promise<SyncWaiting> {
    if (ws !== 'real') return null;
    const [signer, mark] = await Promise.all([
      workspaceRelaySigner(this.keyStore, ws),
      new SettingsRepo(this.db).get<unknown>(PV_PENDING_SETTING),
    ]);
    if (signer === null) return 'certificate';
    return mark !== null ? 'punto_venta' : null;
  }

  /** Whether sync, being on, is paused as the cycle would find it (DEMO_IN_REAL_PAUSED, mailboxChanged). */
  private async readPaused(ws: Workspace, company: Company | null): Promise<boolean> {
    if (company === null) return false;
    if (ws !== 'demo' && company.environment === 'demo') return true;
    const stored = await new SettingsRepo(this.db).get<unknown>(MAILBOX_SETTING);
    return isMailboxIdentity(stored) && (stored.env !== company.environment || stored.cuit !== company.cuit);
  }

  private async keyMaterialFor(ws: Workspace): Promise<{ group: CryptoKey; keys: SyncKeys } | null> {
    const group = await this.groupKeys.get(ws);
    if (!group) return null;
    let keys = this.derived.get(group);
    if (!keys) {
      const fresh = deriveSyncKeys(group);
      this.derived.set(group, fresh);
      // A derivation that failed is tried again next time; the caller still gets the failure.
      fresh.catch(() => {
        if (this.derived.get(group) === fresh) this.derived.delete(group);
      });
      keys = fresh;
    }
    return { group, keys: await keys };
  }

  /**
   * The mailbox sync was turned on for. Sync turned on before it was recorded (or a restored backup from before sync
   * was on, which brings back an older `setting` table) has none: the current one is recorded then.
   */
  private async mailboxIdentity(company: Company): Promise<MailboxIdentity> {
    const settings = new SettingsRepo(this.db);
    const stored = await settings.get<unknown>(MAILBOX_SETTING);
    if (isMailboxIdentity(stored)) return stored;
    const current: MailboxIdentity = { env: company.environment, cuit: company.cuit };
    await settings.set(MAILBOX_SETTING, current);
    return current;
  }

  /**
   * One mailbox per workspace, AFIP environment, CUIT and register (a new group means a new register id), with the
   * bundle ids handled from it.
   */
  private async mailboxFor(
    ws: Workspace,
    company: Company,
    registerId: string,
    key: CryptoKey,
  ): Promise<{ box: Mailbox; seen: Set<string> }> {
    const id = `${ws}|${company.environment}|${company.cuit}|${registerId}`;
    if (this.mailbox?.id === id) return this.mailbox;
    const box = await this.mailboxFactory({
      workspace: ws,
      env: company.environment,
      cuit: company.cuit,
      puntoVenta: company.puntoVenta,
      key,
      signer: () => workspaceRelaySigner(this.keyStore, ws),
    });
    this.mailbox = { id, box, seen: new Set() };
    return this.mailbox;
  }
}
