import 'fake-indexeddb/auto';
import { type Signal, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { type Route, provideRouter } from '@angular/router';
import { routes } from '../../app.routes';
import { APP_VERSION } from '../../core/app-version';
import { KEY_STORE } from '../../core/key-store-token';
import { WorkspaceService } from '../../core/workspace';
import { KeyStore } from '../../crypto/key-store';
import { Database } from '../../data/database';
import { type MemoryDb, openMemoryDb } from '../../data/memory-db.spec-util';
import { DEMO_COMPANY } from '../../data/seed-demo';
import { formatArs } from '../../domain/money';
import { DEMO_REGISTER_ID, DEMO_REGISTER_NAME, demoLiveStatus } from '../../sync/demo-register';
import type { LiveStatus } from '../../sync/live/live-messages';
import { CLOCK_OFF, LiveService, type LivePeerView } from '../../sync/live/live-service';
import { SYNC_CHANNEL, SYNC_KEY_STORE, SyncService, type SyncStatus } from '../../sync/sync-service';
import { memoryKeys } from '../../sync/tab-doubles.spec-util';
import { formatDateTimeAr } from '../caja/caja-labels';
import { axeViolations } from '../caja/caja.spec-util';
import { LivePanelPage } from './live-panel-page';

const text = (n: Element | null | undefined) => n?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
const SELF = '6f1c1b8e-0000-4000-8000-000000000001';

const peer = (p: Partial<LivePeerView>): LivePeerView => ({
  registerId: crypto.randomUUID(),
  name: 'Caja',
  puntoVenta: 4,
  self: false,
  state: 'offline',
  rttMs: null,
  lastSeenAt: null,
  status: null,
  clockAhead: false,
  data: null,
  simulated: false,
  ...p,
});
const self = (p: Partial<LivePeerView> = {}) => peer({ registerId: SELF, name: 'Caja 1', puntoVenta: 3, self: true, state: 'online', ...p });

const status: LiveStatus = {
  name: 'Caja 2',
  puntoVenta: 4,
  caja: { comprobantes: 12, total: 4_177_686, efectivoEnCaja: 1_250_000 },
  lastInvoice: { ptoVta: 4, nro: 1042, at: '2026-12-07T23:05:00.000Z' },
  pending: 2,
  environment: 'homo',
  visible: true,
  version: '2026.12.07',
};

/** The cards in order: each one's heading, badges, other lines and its facts (dt → dd). */
function cards(el: HTMLElement) {
  return [...el.querySelectorAll('ul.registers > li')].map((li) => ({
    title: text(li.querySelector('h2')),
    badges: [...li.querySelectorAll('.badge')].map((b) => text(b)),
    pv: text(li.querySelector('.pv')) || null,
    state: text(li.querySelector('.state')) || null,
    facts: [...li.querySelectorAll('dl dt')].map((dt) => [text(dt), text(dt.nextElementSibling)]),
  }));
}

describe('LivePanelPage (/cajas/en-vivo)', () => {
  describe('with LiveService and SyncService stubbed', () => {
    let peers: ReturnType<typeof signal<LivePeerView[]>>;
    let clockOff: ReturnType<typeof signal<boolean>>;
    let sync: { status: ReturnType<typeof signal<SyncStatus>>; waiting: ReturnType<typeof signal<'certificate' | 'punto_venta' | null>> };

    beforeEach(() => {
      peers = signal<LivePeerView[]>([]);
      clockOff = signal(false);
      sync = { status: signal<SyncStatus>('idle'), waiting: signal<'certificate' | 'punto_venta' | null>(null) };
      TestBed.configureTestingModule({
        providers: [
          provideRouter([]),
          {
            provide: LiveService,
            useValue: { peers: peers.asReadonly() satisfies Signal<LivePeerView[]>, clockOff: clockOff.asReadonly() satisfies Signal<boolean> },
          },
          { provide: SyncService, useValue: sync },
        ],
      });
    });

    async function render() {
      const fixture = TestBed.createComponent(LivePanelPage);
      fixture.detectChanges();
      await fixture.whenStable();
      const el = fixture.nativeElement as HTMLElement;
      const refresh = async () => {
        fixture.detectChanges();
        await fixture.whenStable();
      };
      return { fixture, el, refresh };
    }

    it('one card per register, this one first then by name; a register without punto de venta reads "Caja 3 (sin punto de venta)"', async () => {
      peers.set([
        peer({ name: 'Caja 3', puntoVenta: null }),
        peer({ name: 'Depósito', puntoVenta: 7 }),
        self(),
        peer({ name: 'Caja 2', puntoVenta: 4 }),
      ]);
      const { el } = await render();
      expect(text(el.querySelector('h1'))).toBe('Cajas en vivo');
      expect(text(el.querySelector('.lead'))).toBe('Cada caja del grupo y lo que está haciendo. Se actualiza sola.');
      expect(cards(el).map((c) => [c.title, c.pv])).toEqual([
        ['Caja 1', 'Punto de venta 0003'],
        ['Caja 2', 'Punto de venta 0004'],
        ['Caja 3 (sin punto de venta)', null],
        ['Depósito', 'Punto de venta 0007'],
      ]);
      expect(cards(el).map((c) => c.badges)).toEqual([['Esta caja'], [], [], []]);
      // A list for assistive technology even without its bullets (Safari drops the role with list-style none).
      expect(el.querySelector('ul.registers')?.getAttribute('role')).toBe('list');
      // The list changes every 5 s: announcing each change would flood a screen reader.
      expect(el.querySelector('[aria-live]')).toBeNull();
      expect(el.querySelector('ul.registers [role="status"], ul.registers [role="alert"]')).toBeNull();
      // Read-only: links only, no buttons.
      expect(el.querySelectorAll('button')).toHaveLength(0);
    });

    it('the three states, with the round trip and the last-seen date and time', async () => {
      const seen = '2026-12-07T23:05:00.000Z';
      peers.set([
        self(),
        peer({ name: 'A directa', state: 'direct', rttMs: 23 }),
        peer({ name: 'B directa sin ping', state: 'direct', rttMs: null }),
        peer({ name: 'C en línea', state: 'online', lastSeenAt: seen }),
        peer({ name: 'D sin conexión', state: 'offline', lastSeenAt: seen }),
        peer({ name: 'E nunca vista', state: 'offline' }),
      ]);
      const { el } = await render();
      expect(cards(el).map((c) => [c.title, c.state])).toEqual([
        // This register's own card has no state line.
        ['Caja 1', null],
        ['A directa', 'En línea, conexión directa · 23 ms'],
        ['B directa sin ping', 'En línea, conexión directa'],
        ['C en línea', 'En línea, sin conexión directa'],
        ['D sin conexión', `Sin conexión · visto por última vez ${formatDateTimeAr(seen)}`],
        ['E nunca vista', 'Sin conexión'],
      ]);
      // An Argentine date and time on a 24-hour clock (23:05 UTC is 20:05 in Buenos Aires).
      expect(cards(el)[4].state).toMatch(/7\/12\/26.*20:05$/);
    });

    it('a connected register shows its open caja, last invoice, changes waiting, environment, page and version with the exact labels', async () => {
      peers.set([self({ status: { ...status, name: 'Caja 1', puntoVenta: 3, environment: 'demo', caja: null, lastInvoice: null, pending: 0 } }), peer({ name: 'Caja 2', state: 'direct', rttMs: 9, status })]);
      const { el, refresh } = await render();
      const [own, other] = cards(el);
      expect(other.facts).toEqual([
        ['Comprobantes en la caja abierta', '12'],
        ['Total de la caja abierta', '$ 41.776,86'],
        ['Efectivo en caja', '$ 12.500,00'],
        ['Último comprobante', `0004-00001042, ${formatDateTimeAr(status.lastInvoice!.at)}`],
        ['Cambios sin enviar al buzón', '2'],
        ['Entorno', 'Homologación'],
        ['Página', 'Visible'],
        ['Versión', '2026.12.07'],
      ]);
      // Its own card, from its own status: no comprobante yet in the open caja, no invoice yet.
      expect(own.facts).toEqual([
        ['Comprobantes en la caja abierta', 'Caja sin comprobantes'],
        ['Último comprobante', 'Todavía no hay'],
        ['Cambios sin enviar al buzón', '0'],
        ['Entorno', 'Demo: AFIP simulado'],
        ['Página', 'Visible'],
        ['Versión', '2026.12.07'],
      ]);

      peers.set([self(), peer({ name: 'Caja 2', state: 'direct', rttMs: 9, status: { ...status, environment: 'prod', visible: false } })]);
      await refresh();
      expect(cards(el)[1].facts).toContainEqual(['Entorno', 'Producción']);
      expect(cards(el)[1].facts).toContainEqual(['Página', 'En segundo plano']);
      // Without a status (never connected), there is nothing to list.
      expect(cards(el)[0].facts).toEqual([]);
    });

    it('a register that is not linked keeps its state line but shows no status: what it said last is no longer live', async () => {
      const seen = '2026-12-07T23:05:00.000Z';
      peers.set([
        self({ state: 'offline', status: { ...status, name: 'Caja 1', puntoVenta: 3 } }),
        peer({ name: 'Caja 2', state: 'offline', lastSeenAt: seen, status }),
        peer({ name: 'Caja 3', state: 'online', status }),
        peer({ name: 'Caja 4', state: 'direct', rttMs: 9, status }),
      ]);
      const { el } = await render();
      expect(cards(el).map((c) => [c.title, c.state, c.facts.length > 0])).toEqual([
        // This register's own status is read here, live: it stays, whatever its mesh does.
        ['Caja 1', null, true],
        ['Caja 2', `Sin conexión · visto por última vez ${formatDateTimeAr(seen)}`, false],
        ['Caja 3', 'En línea, sin conexión directa', false],
        ['Caja 4', 'En línea, conexión directa · 9 ms', true],
      ]);
      expect(el.querySelectorAll('dl.facts')).toHaveLength(2);
    });

    it('"Reloj adelantado" and "Datos iguales" / "Datos distintos" badges', async () => {
      peers.set([
        self(),
        peer({ name: 'A', state: 'direct', rttMs: 5, data: 'equal' }),
        peer({ name: 'B', state: 'direct', rttMs: 5, data: 'different', clockAhead: true }),
        peer({ name: 'C', state: 'offline', clockAhead: true }),
        peer({ name: 'D', state: 'online' }),
      ]);
      const { el } = await render();
      expect(cards(el).map((c) => [c.title, c.badges])).toEqual([
        ['Caja 1', ['Esta caja']],
        ['A', ['Datos iguales']],
        ['B', ['Reloj adelantado', 'Datos distintos']],
        ['C', ['Reloj adelantado']],
        ['D', []],
      ]);
    });

    it('the page updates when LiveService.peers changes, with no polling of its own', async () => {
      const setInterval = vi.spyOn(globalThis, 'setInterval');
      const setTimeout = vi.spyOn(globalThis, 'setTimeout');
      // jsdom runs requestAnimationFrame (Angular's rendering) on a 60 Hz interval: that one is not polling.
      const timers = () =>
        [...setInterval.mock.calls, ...setTimeout.mock.calls].map(([, ms]) => Number(ms ?? 0)).filter((ms) => ms > 1000 / 60);
      const other = peer({ name: 'Caja 2', state: 'offline' });
      peers.set([self(), other]);
      const { el, refresh } = await render();
      expect(cards(el)[1].state).toBe('Sin conexión');

      peers.set([self(), { ...other, state: 'direct', rttMs: 12, status }]);
      await refresh();
      expect(cards(el)[1].state).toBe('En línea, conexión directa · 12 ms');
      expect(cards(el)[1].facts[0]).toEqual(['Comprobantes en la caja abierta', '12']);

      peers.set([self(), peer({ name: 'Caja 4', puntoVenta: 6 }), { ...other, state: 'online' }]);
      await refresh();
      expect(cards(el).map((c) => [c.title, c.state])).toEqual([
        ['Caja 1', null],
        ['Caja 2', 'En línea, sin conexión directa'],
        ['Caja 4', 'Sin conexión'],
      ]);
      expect(timers()).toEqual([]);
    });

    it('sync off and waiting variants', async () => {
      sync.status.set('off');
      peers.set([]);
      const { el, refresh } = await render();
      expect(text(el.querySelector('.empty p'))).toBe('La sincronización está apagada en esta caja.');
      const link = [...el.querySelectorAll('a')].find((a) => text(a) === 'Activala en Cajas');
      expect(link?.getAttribute('href')).toBe('/cajas');
      expect(el.querySelector('ul.registers')).toBeNull();
      expect(await axeViolations(el)).toEqual([]);

      // Waiting for the certificate (a register that joined by pairing): its own card, and what it waits for.
      sync.status.set('idle');
      sync.waiting.set('certificate');
      peers.set([self({ puntoVenta: null, state: 'offline' }), peer({ name: 'Caja 2', state: 'offline' })]);
      await refresh();
      expect(cards(el).map((c) => [c.title, c.badges])).toEqual([['Caja 1 (sin punto de venta)', ['Esta caja']]]);
      const note = el.querySelector('.note');
      expect(text(note)).toBe('Esta caja espera su certificado para sincronizar.');
      expect(note?.getAttribute('role')).toBe('status');
      expect(el.textContent).not.toContain('La sincronización está apagada');
      expect(await axeViolations(el)).toEqual([]);

      sync.waiting.set('punto_venta');
      await refresh();
      expect(text(el.querySelector('.note'))).toBe('Esta caja espera su punto de venta para sincronizar.');

      // No longer waiting: every register again, and no note.
      sync.waiting.set(null);
      await refresh();
      expect(cards(el)).toHaveLength(2);
      expect(el.querySelector('.note')).toBeNull();
    });

    it('a clock surely more than 30 s off the server\'s: the panel says so once, outside the list, as a status', async () => {
      peers.set([self(), peer({ name: 'Caja 2', state: 'offline' })]);
      const { el, refresh } = await render();
      expect(el.textContent).not.toContain('reloj');
      clockOff.set(true);
      await refresh();
      const notes = [...el.querySelectorAll('.note')].filter((n) => text(n) === CLOCK_OFF);
      expect(notes).toHaveLength(1);
      expect(notes[0].getAttribute('role')).toBe('status');
      expect(notes[0].closest('ul.registers')).toBeNull();
      expect(await axeViolations(el)).toEqual([]);
      clockOff.set(false);
      await refresh();
      expect(el.textContent).not.toContain('reloj');
    });

    it('axe clean', async () => {
      peers.set([
        self({ status: { ...status, name: 'Caja 1', puntoVenta: 3 } }),
        peer({ name: 'Caja 2', state: 'direct', rttMs: 23, status, data: 'equal' }),
        peer({ name: 'Caja 3', puntoVenta: null, state: 'online', clockAhead: true, data: 'different' }),
        peer({ name: 'Caja 4', state: 'offline', lastSeenAt: '2026-12-07T23:05:00.000Z', status: { ...status, caja: null, lastInvoice: null } }),
        peer({ name: DEMO_REGISTER_NAME, state: 'direct', rttMs: 8, status: demoLiveStatus(5, new Date()), simulated: true }),
      ]);
      const { el } = await render();
      expect(cards(el)).toHaveLength(5);
      expect(await axeViolations(el)).toEqual([]);
      // Each card is named by its heading.
      for (const card of el.querySelectorAll('ul.registers > li article')) {
        const id = card.getAttribute('aria-labelledby');
        expect(id && card.querySelector(`[id="${id}"]`)?.tagName).toBe('H2');
      }
    });
  });

  it('is the lazy route /cajas/en-vivo inside the guarded children, next to /cajas', async () => {
    const guarded = (routes.find((r) => r.children?.some((c) => c.canActivate?.length))?.children ?? []).find((c) => c.canActivate?.length);
    const children: Route[] = guarded?.children ?? [];
    const live = children.find((c) => c.path === 'cajas/en-vivo');
    expect(children.some((c) => c.path === 'cajas')).toBe(true);
    expect(live?.component).toBeUndefined();
    expect(await live?.loadComponent?.()).toBe(LivePanelPage);
  });

  describe('in the demo, with the real services', () => {
    let mem: MemoryDb;
    let seq = 0;
    beforeAll(async () => {
      mem = await openMemoryDb();
    });
    afterAll(() => mem.close());
    afterEach(() => vi.unstubAllGlobals());

    it('demo: "Caja 2 (simulada)" is online with a simulated status and the "simulada" badge', async () => {
      await mem.reset();
      vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined, removeItem: () => undefined });
      TestBed.configureTestingModule({
        providers: [
          provideRouter([]),
          { provide: KEY_STORE, useValue: new KeyStore(`facturador-keys-live-panel-${++seq}`) },
          { provide: SYNC_KEY_STORE, useValue: memoryKeys() },
          { provide: SYNC_CHANNEL, useValue: () => null },
        ],
      });
      const db = TestBed.inject(Database);
      vi.spyOn(db, 'open').mockImplementation(async () => db.openWith(mem.db));
      await TestBed.inject(WorkspaceService).choose('demo');
      const sync = TestBed.inject(SyncService);
      TestBed.tick();
      await sync.turnOn('Caja 1');
      const live = TestBed.inject(LiveService);
      TestBed.tick();
      // This register's own status is read through LiveService, without a mesh (the demo has none).
      await vi.waitFor(() => expect(live.peers().find((p) => p.self)?.status).not.toBeNull(), { timeout: 10_000 });

      const fixture = TestBed.createComponent(LivePanelPage);
      fixture.detectChanges();
      await fixture.whenStable();
      const el = fixture.nativeElement as HTMLElement;
      const pv = DEMO_COMPANY.puntoVenta + 1;
      const simulated = live.peers().find((p) => p.registerId.toLowerCase() === DEMO_REGISTER_ID)!;
      expect(simulated).toMatchObject({ state: 'direct', rttMs: 8, simulated: true, self: false, puntoVenta: pv });
      const expected = demoLiveStatus(pv, new Date(sync.registers().find((r) => !r.self)!.updatedAt));
      expect(simulated.status).toEqual(expected);
      // Its last invoice is the copy this register holds: the same time, give or take the apply.
      const [copy] = await mem.db.query<{ created_at: Date }>(
        `select created_at from invoice where synced_from = $1 and pto_vta = $2 and nro = 2`,
        [DEMO_REGISTER_ID, pv],
      );
      expect(Math.abs(Date.parse(expected.lastInvoice!.at) - new Date(copy.created_at).getTime())).toBeLessThan(5_000);

      const [own, other] = cards(el);
      expect(own).toMatchObject({ title: 'Caja 1', badges: ['Esta caja'], state: null });
      expect(own.facts).toContainEqual(['Entorno', 'Demo: AFIP simulado']);
      expect(own.facts).toContainEqual(['Versión', APP_VERSION]);
      expect(other).toEqual({
        title: DEMO_REGISTER_NAME,
        badges: ['simulada'],
        pv: `Punto de venta 000${pv}`,
        state: 'En línea, conexión directa · 8 ms',
        facts: [
          ['Comprobantes en la caja abierta', '3'],
          ['Total de la caja abierta', formatArs(expected.caja!.total)],
          ['Efectivo en caja', formatArs(expected.caja!.total)],
          ['Último comprobante', `000${pv}-00000002, ${formatDateTimeAr(expected.lastInvoice!.at)}`],
          ['Cambios sin enviar al buzón', '0'],
          ['Entorno', 'Demo: AFIP simulado'],
          ['Página', 'Visible'],
          ['Versión', APP_VERSION],
        ],
      });
      expect(await axeViolations(el)).toEqual([]);
    }, 30_000);
  });
});
