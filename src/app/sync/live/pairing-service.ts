import { InjectionToken, Service, inject } from '@angular/core';
import { tr } from '../../core/i18n/tr';
import { SERVER_CLOCK } from '../server-clock-token';
import type { RelaySigner } from '../../afip/relay-signature';
import { KEY_STORE } from '../../core/key-store-token';
import { WorkspaceService } from '../../core/workspace';
import { workspaceRelaySigner } from '../../core/workspace-signer';
import { asRecord } from '../../data/convert';
import { Database, inTransaction } from '../../data/database';
import type { Workspace } from '../../data/models';
import { CompanyRepo } from '../../data/repos/company-repo';
import { SettingsRepo } from '../../data/repos/settings-repo';
import { type ApplyResult, PV_PENDING_SETTING, SyncRepo } from '../../data/repos/sync-repo';
import { errorSummary } from '../error-summary';
import { isSignedId } from '../register-identity';
import { keyFromPairingCode } from '../sync-crypto';
import { deriveSyncKeys } from '../sync-keys';
import { MAILBOX_SETTING, MAX_REGISTER_NAME, MissingGroupKeyError, SYNC_KEY_STORE, SyncService, SyncSetupError } from '../sync-service';
import { LIVE_LINK_FACTORY } from './live-service';
import { type HostPhase, type JoinPhase, type JoinedSnapshot, PairingHost, PairingJoiner } from './pairing';
import { JoinerRoom, MemberRoom, type RoomHost, type RoomTransport } from './signal-transport';
import { type PairingInfo, signSnapshot } from './snapshot';

/** Where pairing rooms are: the sync function's (MemberRoom signed, JoinerRoom without a certificate); tests give a MemoryRoomHub. */
export interface PairingRooms {
  host(t: { env: 'homo' | 'prod'; cuit: string; roomId: string; signer: () => Promise<RelaySigner | null> }): RoomHost;
  joiner(roomId: string): RoomTransport;
}

export const PAIRING_ROOMS = new InjectionToken<PairingRooms>('PAIRING_ROOMS', {
  providedIn: 'root',
  factory: (): PairingRooms => {
    const clock = inject(SERVER_CLOCK);
    return {
      host: (t) => new MemberRoom({ ...t, serverClock: clock }),
      joiner: (roomId) => new JoinerRoom({ roomId }),
    };
  },
});

/** What a join copied, counted in B's tables once applied ("Listo: se copiaron la empresa, N productos…"). */
export interface JoinSummary {
  products: number;
  clients: number;
  /** Invoices with synced_from set: the copies of the group's invoices. */
  invoices: number;
  /** The name of the register that sent the data. */
  fromName: string;
}

const NOT_SYNCING = 'Para emparejar una caja nueva, esta caja tiene que estar sincronizando.';
const NOT_EMPTY = 'Esta caja ya tiene una empresa o la sincronización activada, así que no puede unirse a un grupo.';
const WORKSPACE_CHANGED = 'Cambiaste de espacio de trabajo mientras esta caja se unía al grupo. Volvé a intentarlo.';

/**
 * Pairing in the tab where the cashier started it (spec "Pairing a new register", "Tabs": it needs only database reads
 * on A, which any tab can do, and the consent prompt shows there).
 * - host (A, Cajas): sync on, not paused, not waiting, and not needing a resync itself (its history expired: it has no
 *   complete history to give, as LiveMesh's serveResync says too; Cajas shows the generic failure). The room is the group's (keys.roomId) on the mailbox's
 *   environment and CUIT; the snapshot is this register's (SyncRepo.snapshot, its own events signed, refused when sync was
 *   turned on again as another register meanwhile); PairingInfo is the company's empresa, the mailbox's environment, and how many
 *   registers this one knows.
 * - join (B, Configuración): the real workspace without a company and with sync off. It derives the group key and keys
 *   from the code, runs a PairingJoiner, then stores the group key and its own new register's key and, in one Database.save(), the company (with the
 *   form's first-time punto de venta 1), the mailbox and PV_PENDING_SETTING, sync turned on as the name the join form
 *   gave ("Caja <n + 1>" when left as prefilled) with no punto de venta, the snapshot applied and finished. A failure deletes the group key again, so nothing stays stored
 *   (Review Focus 3), unless sync is on after all (the transaction committed); a failure after the store (telling A,
 *   re-reading the screens' state) is logged and fails nothing.
 */
@Service()
export class PairingService {
  private readonly db = inject(Database);
  private readonly workspace = inject(WorkspaceService);
  private readonly sync = inject(SyncService);
  private readonly keyStore = inject(KEY_STORE);
  private readonly groupKeys = inject(SYNC_KEY_STORE);
  private readonly rooms = inject(PAIRING_ROOMS);
  private readonly linkFactory = inject(LIVE_LINK_FACTORY);
  /** The join waiting for its transfer, which abortJoin stops; null once the transfer arrived. */
  private joining: PairingJoiner | null = null;

  /** A's pairing, not started (PairingHost.start opens the room). Throws when this register may not pair now. */
  async host(onPhase: (p: HostPhase) => void = () => undefined): Promise<PairingHost> {
    const ws = this.workspace.current();
    const company = this.workspace.company();
    if (ws !== 'real' || company === null || company.environment === 'demo') throw new SyncSetupError(tr(NOT_SYNCING));
    const repo = new SyncRepo(this.db);
    const settings = new SettingsRepo(this.db);
    const [state, stored, signer, pending, registers] = await Promise.all([
      repo.state(),
      settings.get<unknown>(MAILBOX_SETTING),
      workspaceRelaySigner(this.keyStore, ws),
      settings.get<unknown>(PV_PENDING_SETTING),
      repo.registers(),
    ]);
    const mailbox = asRecord(stored);
    // Sync on, not paused (the mailbox is the company's), not waiting (a certificate, no punto de venta pending).
    // An id from before signatures changes in the leader's next cycle.
    if (state === null || !isSignedId(state.registerId)) throw new SyncSetupError(tr(NOT_SYNCING));
    if (mailbox?.['env'] !== company.environment || mailbox['cuit'] !== company.cuit) throw new SyncSetupError(tr(NOT_SYNCING));
    if (signer === null || pending !== null) throw new SyncSetupError(tr(NOT_SYNCING));
    // Its mailbox history expired: it has no complete history to give (like serveResync), until a resync clears it.
    if (state.resyncNeeded) throw new SyncSetupError(tr(NOT_SYNCING));
    const material = await this.sync.keyMaterial();
    if (material === null) throw new MissingGroupKeyError();
    const identity = await this.sync.identityOf(state.registerId);
    if (this.workspace.current() !== ws) throw new SyncSetupError(tr(NOT_SYNCING));
    const env = company.environment;
    const registerId = state.registerId.toLowerCase();
    const pairing: PairingInfo = {
      empresa: {
        cuit: company.cuit,
        razonSocial: company.razonSocial,
        condicionIva: company.condicionIva,
        domicilio: company.domicilio,
        inicioActividades: company.inicioActividades,
        iibb: company.iibb,
      },
      environment: env,
      knownRegisters: registers.length,
    };
    return new PairingHost({
      room: this.rooms.host({ env, cuit: company.cuit, roomId: material.keys.roomId, signer: () => workspaceRelaySigner(this.keyStore, ws) }),
      roomId: material.keys.roomId,
      keys: material.keys,
      groupKey: material.group,
      linkFactory: this.linkFactory,
      snapshot: async () => {
        const snap = await repo.snapshot();
        if (snap.from !== registerId) throw new SyncSetupError(tr(NOT_SYNCING));
        return signSnapshot(identity, snap);
      },
      fromName: state.registerName,
      pairing,
      onPhase,
    });
  }

  /**
   * B joins the group of `code` as the register `name` (the join form's "Nombre de esta caja", trimmed; null when the
   * cashier left it as prefilled, and then "Caja <n + 1>", n being the registers A knows): resolves with what it copied
   * once everything is stored and A was told; rejects with a SyncSetupError (a name that is empty or longer than
   * MAX_REGISTER_NAME, before anything starts), a PairingCodeError (a bad code), a PairingError (see its codes), or
   * another error, and then nothing is stored.
   */
  async join(code: string, name: string | null, onPhase: (p: JoinPhase) => void): Promise<JoinSummary> {
    const registerName = name?.trim() ?? null;
    if (registerName === '') throw new SyncSetupError(tr('Ingresá el nombre de esta caja.'));
    if (registerName !== null && registerName.length > MAX_REGISTER_NAME) {
      throw new SyncSetupError(tr('El nombre de la caja puede tener hasta {0} caracteres.', MAX_REGISTER_NAME));
    }
    const ws = this.workspace.current();
    if (ws !== 'real' || this.workspace.company() !== null || (await new SyncRepo(this.db).state()) !== null) {
      throw new SyncSetupError(tr(NOT_EMPTY));
    }
    const group = await keyFromPairingCode(code);
    const keys = await deriveSyncKeys(group);
    const joiner = new PairingJoiner({
      room: this.rooms.joiner(keys.roomId),
      roomId: keys.roomId,
      keys,
      groupKey: group,
      linkFactory: this.linkFactory,
      onPhase,
    });
    this.joining?.abort();
    this.joining = joiner;
    let stored: { summary: JoinSummary; applied: ApplyResult };
    try {
      const joined = await joiner.run();
      if (this.joining === joiner) this.joining = null;
      if (this.workspace.current() !== ws) throw new SyncSetupError(tr(WORKSPACE_CHANGED));
      stored = await this.store(ws, group, joined, registerName);
    } catch (e) {
      if (this.joining === joiner) this.joining = null;
      joiner.abort();
      throw e;
    }
    // Everything is stored: what follows only tells A and updates the screens, so its failures fail nothing.
    const after = async (what: string, step: () => Promise<void>) => {
      try {
        await step();
      } catch (e) {
        console.error(what, errorSummary(e));
      }
    };
    await after('No se pudo avisar a la otra caja que terminó la copia', () => joiner.confirm());
    await after('No se pudo leer de nuevo la empresa', () => this.workspace.refreshCompany());
    await after('No se pudo leer de nuevo el estado de la sincronización', () => this.sync.refresh());
    // A row the group's rules refuse here (a product code a local one holds, say) is listed in Cajas like any conflict.
    if (stored.applied.conflicts.length) await after('No se pudieron mostrar los cambios que no se copiaron', async () => this.sync.reportApplied(stored.applied));
    return stored.summary;
  }

  /** Stops a join still waiting for its transfer (the screen went away). Nothing is stored. */
  abortJoin(): void {
    this.joining?.abort();
    this.joining = null;
  }

  /**
   * The group key, then everything else in one transaction (storingGroupKey: no refresh takes the key for an orphan
   * meanwhile). A failure takes the group key back out, unless sync is on after all (the transaction committed before
   * something after it failed): then it is the group's.
   */
  private async store(
    ws: Workspace,
    group: CryptoKey,
    joined: JoinedSnapshot,
    name: string | null,
  ): Promise<{ summary: JoinSummary; applied: ApplyResult }> {
    const pairing = joined.begin.pairing;
    if (pairing === null) throw new RangeError('Not a pairing snapshot');
    return this.sync.storingGroupKey(ws, () => this.storeGuarded(ws, group, joined, pairing, name ?? tr('Caja {0}', pairing.knownRegisters + 1)));
  }

  private async storeGuarded(
    ws: Workspace,
    group: CryptoKey,
    joined: JoinedSnapshot,
    pairing: PairingInfo,
    name: string,
  ): Promise<{ summary: JoinSummary; applied: ApplyResult }> {
    await this.groupKeys.put(ws, group);
    try {
      const as = await this.sync.newRegister(await new SyncRepo(this.db).formerRegisterIds());
      return await this.db.save(async (tx) => {
        const t = inTransaction(tx);
        const companies = new CompanyRepo(t);
        const repo = new SyncRepo(t);
        // Another tab may have saved a company or turned sync on while this one waited.
        if ((await companies.get()) !== null || (await repo.state()) !== null) throw new SyncSetupError(tr(NOT_EMPTY));
        await companies.save({ ...pairing.empresa, environment: pairing.environment, puntoVenta: 1 });
        const settings = new SettingsRepo(t);
        await settings.set(MAILBOX_SETTING, { env: pairing.environment, cuit: pairing.empresa.cuit });
        await settings.set(PV_PENDING_SETTING, true);
        await repo.enable(name, null, pairing.environment, as);
        const applied = await repo.applySnapshot({ registerEvents: joined.registerEvents, rows: joined.rows }, null);
        await repo.finishSnapshot(joined.begin.vector, joined.begin.cursor);
        const [counts] = await t.query<{ products: number; clients: number; invoices: number }>(
          `select (select count(*)::int from product) as products,
                  (select count(*)::int from client where not is_default) as clients,
                  (select count(*)::int from invoice where synced_from is not null) as invoices`,
        );
        return { summary: { ...counts, fromName: joined.begin.fromName }, applied };
      });
    } catch (e) {
      try {
        if ((await new SyncRepo(this.db).state()) === null) await this.groupKeys.delete(ws);
      } catch (d) {
        // Left behind, the key goes at the next refresh with sync still off (SyncService.dropOrphanKey).
        console.error('No se pudo borrar la clave del grupo de este dispositivo', errorSummary(d));
      }
      throw e;
    }
  }
}
