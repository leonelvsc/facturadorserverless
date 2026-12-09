import { DestroyRef, InjectionToken, Service, Signal, effect, inject, signal, untracked } from '@angular/core';
import { SERVER_CLOCK } from '../server-clock-token';
import type { RelaySigner } from '../../afip/relay-signature';
import { KEY_STORE } from '../../core/key-store-token';
import { WorkspaceService } from '../../core/workspace';
import { workspaceRelaySigner } from '../../core/workspace-signer';
import { asRecord } from '../../data/convert';
import { Database } from '../../data/database';
import { SYNC_NOTIFY_CHANNEL } from '../../data/migrations';
import type { Company, Workspace } from '../../data/models';
import { SettingsRepo } from '../../data/repos/settings-repo';
import { type ApplyResult, PV_PENDING_SETTING, SyncRepo, type SyncState } from '../../data/repos/sync-repo';
import { DEMO_REGISTER_ID, demoLiveStatus } from '../demo-register';
import { errorSummary } from '../error-summary';
import { isSignedId } from '../register-identity';
import { MAILBOX_SETTING, SYNC_CHANNEL, type SyncChannel, type SyncMessage, SyncService } from '../sync-service';
import type { HaveVector } from '../sync-types';
import type { LinkFactory } from './link';
import type { LiveStatus } from './live-messages';
import { type LiveLog, LiveMesh, type LiveMeshOptions, type LivePeer, ONLINE_WINDOW_MS } from './live-mesh';
import { readLiveStatus } from './live-status';
import { PeerLink } from './peer-link';
import { RelaySignals, type SignalTransport } from './signal-transport';
import type { SnapshotBegin, SnapshotSink } from './snapshot';

/** What Cajas and the live panel say while LiveService.clockOff() holds. */
export const CLOCK_OFF = 'El reloj de esta caja parece desfasado: revisá la fecha y la hora.';

/** How long a tab still counts as visible after it hid, or after another tab's last request. */
export const LIVE_VISIBLE_GRACE_MS = 60_000;
/** How often LiveService checks whether the mesh should run (the grace above, a certificate added, the leader). */
export const LIVE_CHECK_INTERVAL_MS = 5_000;
/** The round trip the demo shows for its simulated register. */
export const DEMO_RTT_MS = 8;

/** PGlite 0.6.1's PGliteWorker rejects an operation in flight when the database leader tab changes with this. */
const LEADER_CHANGED = 'Leader changed';
const isLeaderChange = (e: unknown): boolean => e instanceof Error && e.message.startsWith(LEADER_CHANGED);

/** One register of the group as the live panel shows it: sync_register, merged with what the live mesh knows. */
export interface LivePeerView {
  registerId: string;
  name: string;
  puntoVenta: number | null;
  self: boolean;
  /** `direct` while linked; `online` when a hello came within 60 s; otherwise `offline` (this register: whether its mesh runs). */
  state: 'direct' | 'online' | 'offline';
  rttMs: number | null;
  /** ISO time: the latest of its last hello, its last live message and its last_seen_at. */
  lastSeenAt: string | null;
  status: LiveStatus | null;
  /** Its events wait in quarantine: its clock runs ahead (clockAheadRegisters). */
  clockAhead: boolean;
  data: 'equal' | 'different' | null;
  simulated: boolean;
}

/** How live links are made: WebRTC (PeerLink); tests give in-memory ones. */
export const LIVE_LINK_FACTORY = new InjectionToken<LinkFactory>('LIVE_LINK_FACTORY', {
  providedIn: 'root',
  factory: () => (o) => new PeerLink(o),
});

/** The signals route of a mailbox (the function's, signed with the workspace's certificate); tests give a memory hub. */
export const LIVE_SIGNALS = new InjectionToken<
  (t: { env: 'homo' | 'prod'; cuit: string; signer: () => Promise<RelaySigner | null> }) => SignalTransport
>('LIVE_SIGNALS', {
  providedIn: 'root',
  factory: () => {
    const clock = inject(SERVER_CLOCK);
    return (t) => new RelaySignals({ ...t, serverClock: clock });
  },
});

/**
 * The LiveLog over SyncRepo, keyed by the register the mesh started as (`asRegister`, Review Focus 4): once sync is
 * off, or on again as another register, it applies and marks nothing, and its vectors are empty.
 * - apply: the punto de venta this register announced (an invoice of it is refused), the quarantined events whose time
 *   has come first (they are older than what follows them), then the events; with no punto de venta, nothing.
 * - events: SyncRepo.eventsFrom; markSeen: SyncRepo.markSeen; digest: SyncRepo.digest (the divergence check compares
 *   it only at equal coverage, which a log read as another register never has); replaced: SyncRepo.replacedRegisters,
 *   which reads every register announcement in sync_event: it is read again only when the coverage changed (an event
 *   arrived, and an announcement that replaces registers is an event), not at every digest round and 5-second tick.
 */
export function repoLiveLog(repo: SyncRepo, selfId: string, now: () => Date = () => new Date()): LiveLog {
  const self = selfId.toLowerCase();
  let replacedFor: { coverage: string; ids: string[] } | null = null;
  /** Another register's vector (sync was turned on again since) is not this mesh's to tell. */
  const own = (v: HaveVector): HaveVector => (Object.keys(v).some((id) => id.toLowerCase() === self) ? v : {});
  return {
    have: async () => own(await repo.have()),
    held: async () => own(await repo.held()),
    events: (origin, afterSeq, limit) => repo.eventsFrom(origin, afterSeq, limit),
    apply: async (origin, events) => {
      const pv = await repo.announcedPuntoVenta(self);
      if (pv === null) return { applied: 0, skipped: events.length, conflicts: [], quarantined: 0 };
      // The server's time, as the mailbox cycle releases them (a clock that runs off does not hold or free them early).
      const released = await repo.releaseQuarantine(pv, now(), self);
      const result = await repo.applyRemote(origin, events, pv, self);
      return {
        applied: released.applied + result.applied,
        skipped: released.skipped + result.skipped,
        conflicts: [...released.conflicts, ...result.conflicts],
        quarantined: released.quarantined + result.quarantined,
      };
    },
    markSeen: async (origin, at) => {
      await repo.markSeen(origin, at, self);
    },
    digest: () => repo.digest(),
    replaced: async () => {
      const coverage = JSON.stringify(await repo.have());
      if (replacedFor?.coverage === coverage) return replacedFor.ids;
      const ids = await repo.replacedRegisters();
      replacedFor = { coverage, ids };
      return ids;
    },
  };
}

/**
 * The mesh's resync over SyncRepo (spec "Expired history is said, not silent"), keyed by the register the mesh started
 * as (`selfId`, Review Focus 4):
 * - needed: sync is on as that register, and its mailbox history expired (SyncState.resyncNeeded);
 * - snapshot: SyncRepo.snapshot(), served as it is (the mesh drops one read as another register);
 * - sink, one per transfer: begin keeps the vector and cursor; each chunk of events is applied in its own
 *   SyncRepo.applySnapshot with the punto de venta this register announced (none announced fails the transfer), its
 *   result to `onApplied`; end runs SyncRepo.finishSnapshot. Keyed applies and the finish write nothing once sync is off or
 *   on again as another register. A refused event is recorded as seen, so a second transfer does not report it again.
 */
export function repoResync(
  repo: SyncRepo,
  selfId: string,
  hooks: { fromName: () => string; onApplied?: (r: ApplyResult) => void; onDone: () => void },
): NonNullable<LiveMeshOptions['resync']> {
  const self = selfId.toLowerCase();
  const sink = (): SnapshotSink => {
    let head: SnapshotBegin | null = null;
    const apply = async (part: Parameters<SyncRepo['applySnapshot']>[0]) => {
      const pv = await repo.announcedPuntoVenta(self);
      if (pv === null) throw new RangeError('This register announced no punto de venta');
      const result = await repo.applySnapshot(part, pv, self);
      hooks.onApplied?.(result);
    };
    return {
      begin: async (m) => {
        head = m;
      },
      registers: (events) => apply({ registerEvents: events, rows: [] }),
      rows: (rows) => apply({ registerEvents: [], rows }),
      end: async () => {
        if (head !== null) await repo.finishSnapshot(head.vector, head.cursor, self);
      },
    };
  };
  return {
    needed: async () => {
      const state = await repo.state();
      return state !== null && state.registerId.toLowerCase() === self && state.resyncNeeded;
    },
    snapshot: () => repo.snapshot(),
    fromName: hooks.fromName,
    sink,
    onDone: hooks.onDone,
  };
}

/** What the mesh runs for: the workspace, the mailbox (environment and CUIT) and this register. */
interface Target {
  id: string;
  workspace: Workspace;
  env: 'homo' | 'prod';
  cuit: string;
  registerId: string;
}

interface Run {
  target: Target;
  mesh: LiveMesh;
  /** Stops hearing NOTIFY facturador_sync; null when listening failed. */
  unlisten: Promise<(() => Promise<void>) | null>;
}

const sameMailbox = (stored: unknown, company: Company): boolean => {
  const o = asRecord(stored);
  return o !== null && o['env'] === company.environment && o['cuit'] === company.cuit;
};

/** The latest of the times given (ms or ISO), as ISO; null when there is none. */
function latest(...times: (number | string | null)[]): string | null {
  const ms = times.map((t) => (typeof t === 'string' ? Date.parse(t) : t)).filter((t): t is number => t !== null && Number.isFinite(t));
  return ms.length === 0 ? null : new Date(Math.max(...ms)).toISOString();
}

/**
 * The live mesh of the active workspace (spec "Live link between members", "Tabs"). It runs in the database leader tab
 * only, while: the workspace is the real one and its database is ready; sync is on and the company still matches the
 * mailbox sync was turned on for (not paused), in Homologación or Producción; the workspace has a certificate (the
 * signals route needs it) and no punto de venta waits to be chosen (PV_PENDING_SETTING: SyncService.waiting, a register
 * that joined by pairing); the browser is online; and some tab of the workspace is visible: this document, or another
 * tab whose `request` arrived over `facturador-sync-<workspace>` within LIVE_VISIBLE_GRACE_MS (a tab asks only while
 * visible). It stops LIVE_VISIBLE_GRACE_MS after the last visible tab, and at once when sync is turned off or on again
 * as another register, the workspace changes, the browser goes offline or the mailbox is paused: every link closes.
 *
 * Each run holds its own keys (from SyncService.keyMaterial and identityOf) and logs through repoLiveLog, keyed by its register id;
 * NOTIFY facturador_sync (any tab's write, through the leader's PGlite) nudges it (localChange). Live applies are
 * reported to SyncService (reportApplied). It resyncs through repoResync: a register whose mailbox history expired asks
 * a connected one for its snapshot (and serves its own to others); each applied chunk is reported like a live apply,
 * and once the snapshot is finished SyncService reads its state again (Cajas' note goes) and runs a cycle, whose pull
 * starts at the cursor the snapshot brought. `peers` merges SyncService.registers() (this register first, then by name)
 * with the mesh's view, and `clockOff` is the running mesh's (LiveMesh.clockOff); the leader posts both as
 * `{ kind: 'live', peers, clockOff }` on its own instance of the tabs' channel whenever they change (and to a tab that
 * asks), and the other tabs show what it posted.
 *
 * This register's own status (readLiveStatus) is read at every check (every LIVE_CHECK_INTERVAL_MS) while sync is on and
 * some tab is visible, in the leader tab, mesh or not (the demo has none, and a mesh without an open link sends no
 * `have`, the only other time it is read); the registers whose clock runs ahead (SyncRepo.clockAheadRegisters) are read
 * with it while the mesh runs (stopMesh clears them). In the demo workspace, the simulated register (DEMO_REGISTER_ID) is shown linked
 * (`direct`, DEMO_RTT_MS) with demoLiveStatus and `simulated` (spec "Live panel", Demo).
 */
@Service()
export class LiveService {
  private readonly db = inject(Database);
  private readonly workspace = inject(WorkspaceService);
  private readonly sync = inject(SyncService);
  private readonly serverClock = inject(SERVER_CLOCK);
  private readonly keyStore = inject(KEY_STORE);
  private readonly linkFactory = inject(LIVE_LINK_FACTORY);
  private readonly signalsFor = inject(LIVE_SIGNALS);
  private readonly channelFactory = inject(SYNC_CHANNEL);

  private readonly peersState = signal<LivePeerView[]>([]);
  private readonly runningState = signal(false);
  private readonly clockOffState = signal(false);
  /** The group's registers, this one first, then by name, with their live state. */
  readonly peers: Signal<LivePeerView[]> = this.peersState.asReadonly();
  /** This tab runs the live mesh. */
  readonly running: Signal<boolean> = this.runningState.asReadonly();
  /**
   * While the mesh runs: this register's clock is surely more than 30 s off the server's, as ServerClock measured it
   * (LiveMesh.clockOff). Cajas and the live panel show CLOCK_OFF.
   */
  readonly clockOff: Signal<boolean> = this.clockOffState.asReadonly();

  /** Bumped whenever the workspace or its database changes: older checks and messages are dropped. */
  private generation = 0;
  private channel: SyncChannel | null = null;
  private current: Run | null = null;
  /** The latest time some tab of the workspace was seen visible; null when none was yet. */
  private visibleAt: number | null = null;
  private meshPeers: LivePeer[] = [];
  /** The running mesh's clockOff(); false without one. */
  private meshClockOff = false;
  private selfStatus: LiveStatus | null = null;
  private clockAhead = new Set<string>();
  /** In another tab: the view the leader posted last; null until it does. */
  private fromLeader: LivePeerView[] | null = null;
  private lastPosted = '';
  /** Checks run one after another; at most one more waits. */
  private checks: Promise<void> = Promise.resolve();
  private checkQueued = false;
  private checkFailing = false;
  /** A read of this register's status was lost to a leader change, and none succeeded since. */
  private selfLeaderMiss = false;
  /** A failed read of this register's status was logged, and none succeeded since. */
  private selfFailing = false;

  constructor() {
    // The tab's injector going away (the app closing) ends the mesh: no link or timer outlives it.
    inject(DestroyRef).onDestroy(() => {
      this.generation++;
      this.stopMesh();
    });
    effect((onCleanup) => {
      const ws = this.workspace.current();
      const ready = this.db.ready();
      untracked(() => this.reset());
      if (!ws || !ready) return;
      const generation = this.generation;
      const channel = this.channelFactory(`facturador-sync-${ws}`);
      if (channel) channel.onmessage = (e) => this.onMessage(generation, e.data);
      this.channel = channel;
      const check = () => this.check();
      const onVisibility = () => {
        this.noteVisibility();
        this.check();
      };
      const timer = setInterval(check, LIVE_CHECK_INTERVAL_MS);
      document.addEventListener('visibilitychange', onVisibility);
      window.addEventListener('online', check);
      window.addEventListener('offline', check);
      untracked(() => {
        this.noteVisibility();
        this.check();
      });
      onCleanup(() => {
        clearInterval(timer);
        document.removeEventListener('visibilitychange', onVisibility);
        window.removeEventListener('online', check);
        window.removeEventListener('offline', check);
        if (this.channel === channel) this.channel = null;
        channel?.close();
      });
    });
    // What decides whether the mesh runs, and what the view is made of.
    effect(() => {
      this.db.isLeader();
      this.sync.status();
      this.sync.waiting();
      this.sync.registers();
      this.workspace.company();
      untracked(() => {
        this.updateView();
        this.check();
      });
    });
  }

  // ------------------------------------------------------------ When it runs

  private someTabVisible(): boolean {
    return document.visibilityState === 'visible' || (this.visibleAt !== null && Date.now() - this.visibleAt <= LIVE_VISIBLE_GRACE_MS);
  }

  /** This document is visible now, or just hid (it was visible until now). */
  private noteVisibility(): void {
    if (document.visibilityState === 'visible' || this.visibleAt !== null) this.visibleAt = Math.max(this.visibleAt ?? 0, Date.now());
  }

  /** Queues a check of whether the mesh should run (one at a time; requests meanwhile share the next one). */
  private check(): void {
    if (this.checkQueued) return;
    this.checkQueued = true;
    this.checks = this.checks.then(async () => {
      this.checkQueued = false;
      try {
        await this.evaluate();
        this.checkFailing = false;
      } catch (e) {
        if (!this.checkFailing) console.warn('[live] could not check whether to run:', errorSummary(e));
        this.checkFailing = true;
      }
    });
  }

  private async evaluate(): Promise<void> {
    const generation = this.generation;
    if (document.visibilityState === 'visible') this.visibleAt = Date.now();
    const target = await this.target();
    if (generation !== this.generation) return;
    if (target === null) {
      this.stopMesh();
    } else if (this.current?.target.id !== target.id) {
      this.stopMesh();
      await this.startMesh(generation, target);
    }
    await this.refreshSelf(generation);
  }

  /**
   * Leader tab, sync on, some tab of the workspace visible: reads this register's own status (and, while the mesh runs,
   * the registers whose clock runs ahead), unless an open link's `have` reads it anyway. Sync off: none. While no tab is
   * visible nothing is read (no one sees the panel) and the last status stays. A failure is logged once, by name, until
   * a read succeeds; except a single read lost to a leader change (PGlite's LEADER_CHANGED), which the next check reads
   * again.
   */
  private async refreshSelf(generation: number): Promise<void> {
    if (!this.db.isLeader() || !this.db.ready() || this.workspace.company() === null || !this.someTabVisible()) return;
    if (this.current !== null && this.meshPeers.some((p) => p.direct)) return;
    try {
      const state = await new SyncRepo(this.db).state();
      if (generation !== this.generation) return;
      if (state === null) {
        if (this.selfStatus !== null || this.clockAhead.size > 0) {
          this.selfStatus = null;
          this.clockAhead = new Set();
          this.updateView();
        }
      } else {
        await this.readSelf(state.registerId.toLowerCase(), state, generation);
      }
      this.selfLeaderMiss = false;
      this.selfFailing = false;
    } catch (e) {
      if (isLeaderChange(e) && !this.selfLeaderMiss) {
        this.selfLeaderMiss = true;
        return;
      }
      if (!this.selfFailing) console.warn('[live] could not read this register\'s status:', errorSummary(e));
      this.selfFailing = true;
    }
  }

  /** What the mesh should run for now, or null when it must not run. */
  private async target(): Promise<Target | null> {
    const ws = this.workspace.current();
    const company = this.workspace.company();
    if (ws !== 'real' || company === null || !this.db.ready() || !this.db.isLeader()) return null;
    if (company.environment === 'demo' || !navigator.onLine || !this.someTabVisible()) return null;
    const settings = new SettingsRepo(this.db);
    const [state, mailbox, signer, pvPending] = await Promise.all([
      new SyncRepo(this.db).state(),
      settings.get<unknown>(MAILBOX_SETTING),
      workspaceRelaySigner(this.keyStore, ws),
      settings.get<unknown>(PV_PENDING_SETTING),
    ]);
    // Waiting (SyncService.waiting): no certificate, or no punto de venta chosen yet.
    if (state === null || signer === null || pvPending !== null) return null;
    // An id from before signatures: the next cycle changes it (SyncService), and the mesh starts as the new one.
    if (!isSignedId(state.registerId)) return null;
    if (!sameMailbox(mailbox, company) || this.workspace.current() !== ws) return null;
    const registerId = state.registerId.toLowerCase();
    return { id: `${ws}|${company.environment}|${company.cuit}|${registerId}`, workspace: ws, env: company.environment, cuit: company.cuit, registerId };
  }

  private async startMesh(generation: number, t: Target): Promise<void> {
    const material = await this.sync.keyMaterial();
    if (material === null) return;
    const identity = await this.sync.identityOf(t.registerId);
    if (generation !== this.generation || this.current !== null) return;
    const repo = new SyncRepo(this.db);
    const run: Run = {
      target: t,
      unlisten: Promise.resolve(null),
      mesh: new LiveMesh({
        identity,
        env: t.env,
        cuit: t.cuit,
        groupKey: material.group,
        keys: material.keys,
        signals: this.signalsFor({ env: t.env, cuit: t.cuit, signer: () => workspaceRelaySigner(this.keyStore, t.workspace) }),
        linkFactory: this.linkFactory,
        serverClock: this.serverClock,
        log: repoLiveLog(repo, t.registerId, () => new Date(this.serverClock.now())),
        status: () => this.status(t.registerId),
        onChange: (peers) => {
          if (this.current !== run) return;
          this.meshPeers = peers;
          this.meshClockOff = run.mesh.clockOff();
          this.updateView();
        },
        onApplied: (r) => {
          if (this.current === run) this.sync.reportApplied(r);
        },
        resync: repoResync(repo, t.registerId, {
          fromName: () => this.sync.registers().find((r) => r.self)?.name ?? '',
          onApplied: (r) => {
            if (this.current === run) this.sync.reportApplied(r);
          },
          onDone: () => {
            if (this.current !== run) return;
            void this.sync.refresh().then(() => (this.current === run ? this.sync.syncNow() : undefined));
          },
        }),
      }),
    };
    this.current = run;
    this.runningState.set(true);
    run.mesh.start();
    run.unlisten = this.db
      .listen(SYNC_NOTIFY_CHANNEL, () => {
        if (this.current === run) run.mesh.localChange();
      })
      .catch((e: unknown) => {
        console.warn('[live] local changes cannot be heard:', errorSummary(e));
        return null;
      });
  }

  private stopMesh(): void {
    const run = this.current;
    if (run === null) return;
    this.current = null;
    run.mesh.stop();
    void run.unlisten.then((off) => off?.()).catch(() => undefined);
    this.meshPeers = [];
    this.meshClockOff = false;
    this.selfStatus = null;
    this.clockAhead = new Set();
    this.runningState.set(false);
    this.updateView();
  }

  /** This register's status for its `have` (every 5 s); the view shows it too, with the registers whose clock runs ahead. */
  private async status(registerId: string): Promise<LiveStatus> {
    const generation = this.generation;
    return this.readSelf(registerId, await new SyncRepo(this.db).state(), generation);
  }

  /**
   * This register's status (`registerId`, lowercase), read now with the sync state `state` already read; the view takes
   * it while that state is still this register's in the same workspace, and takes the registers whose clock runs ahead
   * only while the mesh runs as it.
   */
  private async readSelf(registerId: string, state: SyncState | null, generation: number): Promise<LiveStatus> {
    const company = this.workspace.company();
    if (company === null) throw new RangeError('There is no company');
    const repo = new SyncRepo(this.db);
    const [puntoVenta, ahead] = await Promise.all([repo.announcedPuntoVenta(registerId), repo.clockAheadRegisters()]);
    const status = await readLiveStatus(this.db, company, state?.registerName ?? '', puntoVenta, this.someTabVisible());
    if (generation === this.generation && state?.registerId.toLowerCase() === registerId) {
      this.selfStatus = status;
      this.clockAhead = this.current?.target.registerId === registerId ? new Set(ahead) : new Set();
      this.updateView();
    }
    return status;
  }

  // ------------------------------------------------------------ The view and the tabs

  private updateView(): void {
    // Another tab shows what the leader posted, once it did.
    if (!this.db.isLeader() && this.fromLeader !== null) return;
    this.peersState.set(this.view());
    this.clockOffState.set(this.meshClockOff);
    this.post(false);
  }

  private view(): LivePeerView[] {
    const now = Date.now();
    const demo = this.workspace.current() === 'demo';
    const mesh = new Map(this.meshPeers.map((p) => [p.registerId.toLowerCase(), p]));
    return this.sync.registers().map((r): LivePeerView => {
      const id = r.registerId.toLowerCase();
      const p = r.self ? undefined : mesh.get(id);
      const online = p?.lastHelloAt != null && now - p.lastHelloAt <= ONLINE_WINDOW_MS;
      const state: LivePeerView['state'] = r.self ? (this.current ? 'online' : 'offline') : p?.direct ? 'direct' : online ? 'online' : 'offline';
      const view: LivePeerView = {
        registerId: r.registerId,
        name: r.name,
        puntoVenta: r.puntoVenta,
        self: r.self,
        state,
        rttMs: p?.direct ? p.rttMs : null,
        lastSeenAt: latest(p?.lastHelloAt ?? null, p?.lastMessageAt ?? null, r.lastSeenAt),
        status: r.self ? this.selfStatus : (p?.status ?? null),
        clockAhead: this.clockAhead.has(id),
        data: p?.data ?? null,
        simulated: false,
      };
      // Its status is built with the time its announcement was applied here, close to the `now` of the events the demo
      // mailbox was seeded with (demoMailbox): its last invoice's time matches the copy this register holds.
      if (demo && !r.self && id === DEMO_REGISTER_ID && r.puntoVenta !== null) {
        return { ...view, state: 'direct', rttMs: DEMO_RTT_MS, status: demoLiveStatus(r.puntoVenta, new Date(r.updatedAt)), simulated: true };
      }
      return view;
    });
  }

  /** Leader only: the view to the other tabs, when it changed since it was last posted (or when one asks). */
  private post(force: boolean): void {
    const channel = this.channel;
    if (channel === null || !this.db.isLeader()) return;
    const message: SyncMessage = { kind: 'live', peers: this.peersState(), clockOff: this.clockOffState() };
    const json = JSON.stringify(message);
    if (!force && json === this.lastPosted) return;
    this.lastPosted = json;
    try {
      channel.postMessage(message);
    } catch {
      // Closed: the workspace is changing.
    }
  }

  private onMessage(generation: number, message: SyncMessage): void {
    if (generation !== this.generation || typeof message !== 'object' || message === null) return;
    if (message.kind === 'request') {
      if (!this.db.isLeader()) return;
      // Another tab asks only while it is visible: it keeps the mesh running, and it gets the view.
      this.visibleAt = Date.now();
      this.post(true);
      this.check();
    } else if (message.kind === 'live') {
      if (this.db.isLeader() || !Array.isArray(message.peers)) return;
      this.fromLeader = message.peers;
      this.peersState.set(message.peers);
      this.clockOffState.set(message.clockOff === true);
    }
  }

  private reset(): void {
    this.generation++;
    this.stopMesh();
    this.visibleAt = null;
    this.fromLeader = null;
    this.lastPosted = '';
    this.clockAhead = new Set();
    this.meshClockOff = false;
    this.peersState.set([]);
    this.clockOffState.set(false);
  }
}
