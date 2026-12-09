import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { DebugRecorder } from '../../afip/debug-recorder';
import { SimulatedAfip, SimState, SimStateStore } from '../../afip/simulated/simulated-afip';
import { AccessTicket, SigningIdentity, TicketCache, WsaaClient } from '../../afip/wsaa-client';
import { AfipContext } from '../../core/afip-context';
import { Workspace, WorkspaceService } from '../../core/workspace';
import { createSelfSignedCertificate } from '../../crypto/certificates';
import { exportPkcs8, generateExtractableKeyPair, importSigningKey } from '../../crypto/keys';
import { DebugDrawer } from './debug-drawer';
import { DebugUi } from './debug-ui';

class MemStore implements SimStateStore {
  state: SimState | null = null;
  async load() { return this.state ? structuredClone(this.state) : null; }
  async save(s: SimState) { this.state = structuredClone(s); }
}
class MemCache implements TicketCache {
  readonly map = new Map<string, AccessTicket>();
  async get(env: string, cuit: string, service: string) { return this.map.get(`${env}|${cuit}|${service}`) ?? null; }
  async put(env: string, cuit: string, service: string, t: AccessTicket) { this.map.set(`${env}|${cuit}|${service}`, t); }
}

const CUIT = '30712345671';

describe('DebugDrawer', () => {
  let id: SigningIdentity;
  const current = signal<Workspace | null>('demo');
  let recorder: DebugRecorder;
  let sim: SimulatedAfip;
  let token: string;

  beforeAll(async () => {
    const keys = await generateExtractableKeyPair();
    const cert = await createSelfSignedCertificate(keys, { cuit: CUIT, razonSocial: 'Demo SA', alias: 'demo' });
    id = { cuit: CUIT, privateKey: await importSigningKey(await exportPkcs8(keys.privateKey)), certificatePem: cert };
  });

  beforeEach(async () => {
    localStorage.removeItem('fac.debug');
    current.set('demo');
    recorder = new DebugRecorder();
    sim = new SimulatedAfip({ store: new MemStore(), latencyMs: [0, 0] });
    const wsaa = new WsaaClient(recorder.wrap(sim, () => 'AFIP simulado (en tu navegador)', { simulated: true }), new MemCache());
    token = (await wsaa.getTicket('homo', id, 'wsfe')).token;
    TestBed.configureTestingModule({
      providers: [
        { provide: AfipContext, useValue: { recorder, simulator: signal(sim) } },
        { provide: WorkspaceService, useValue: { current } },
      ],
    });
  });

  afterEach(() => localStorage.removeItem('fac.debug'));

  async function render() {
    const fixture = TestBed.createComponent(DebugDrawer);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    return { fixture, el: fixture.nativeElement as HTMLElement };
  }

  async function openTab(f: Awaited<ReturnType<typeof render>>, label: string) {
    const tab = [...f.el.querySelectorAll<HTMLElement>('[role="tab"]')].find((t) => t.textContent?.trim() === label)!;
    tab.click();
    await f.fixture.whenStable();
    f.fixture.detectChanges();
    return tab;
  }

  it('renders the loginCms row and the decoded CMS with SHA-256 and messageDigest', async () => {
    const f = await render();
    const cells = [...f.el.querySelectorAll('tbody tr td')].map((c) => c.textContent?.trim());
    expect(cells[0]).toBe('loginCms');
    expect(cells[1]).toBe('AFIP simulado (en tu navegador)');
    expect([...f.el.querySelectorAll('[role="tab"]')].map((t) => t.textContent?.trim())).toEqual([
      'SOAP enviado', 'Respuesta', 'Ticket (TRA)', 'CMS firmado', 'CMS decodificado',
    ]);
    await openTab(f, 'CMS decodificado');
    const panel = f.el.querySelector('[role="tabpanel"]')!.textContent!;
    expect(panel).toContain('SHA-256');
    expect(panel).toContain('messageDigest');
    expect(panel).toContain('Demo SA');
    await openTab(f, 'Ticket (TRA)');
    expect(f.el.querySelector('[role="tabpanel"]')!.textContent).toContain('<loginTicketRequest');
    await openTab(f, 'CMS firmado');
    expect(f.el.querySelector('[role="tabpanel"]')!.textContent!.trim()).toBe(recorder.exchanges()[0].cmsBase64);
  });

  it('an undecodable CMS shows a fallback message instead of breaking the drawer', async () => {
    const [good] = recorder.exchanges();
    const bad = { ...good, id: 99, cmsBase64: '!!!' };
    TestBed.overrideProvider(AfipContext, {
      useValue: { recorder: { exchanges: signal([bad]), clear() {} }, simulator: signal(sim) },
    });
    const f = await render();
    for (const label of ['Ticket (TRA)', 'CMS decodificado']) {
      await openTab(f, label);
      expect(f.el.querySelector('[role="tabpanel"]')!.textContent).toContain('No se pudo decodificar el CMS.');
    }
    expect(f.el.querySelector('footer')).not.toBeNull();
  });

  it('shows the relay signature headers and the exact text that was signed', async () => {
    const [good] = recorder.exchanges();
    const headers = { 'X-Relay-Cert': 'Q0VSVA==', 'X-Relay-Time': '1796500000000', 'X-Relay-Signature': 'U0lH' };
    const signed = {
      ...good,
      id: 7,
      operation: 'FEDummy',
      target: 'wsfe-homo' as const,
      soapAction: '"http://ar.gov.afip.dif.FEV1/FEDummy"',
      requestBody: '<soap/>',
      cmsBase64: null,
      requestHeaders: headers,
    };
    TestBed.overrideProvider(AfipContext, {
      useValue: { recorder: { exchanges: signal([signed]), clear() {} }, simulator: signal(sim) },
    });
    const f = await render();
    expect([...f.el.querySelectorAll('[role="tab"]')].map((t) => t.textContent?.trim())).toEqual([
      'SOAP enviado', 'Firma del relay', 'Respuesta',
    ]);
    await openTab(f, 'Firma del relay');
    await f.fixture.whenStable();
    f.fixture.detectChanges();
    const panel = f.el.querySelector('[role="tabpanel"]')!;
    expect(panel.textContent).toContain('X-Relay-Cert: Q0VSVA==');
    expect(panel.textContent).toContain('X-Relay-Time: 1796500000000');
    expect(panel.textContent).toContain('X-Relay-Signature: U0lH');
    expect(panel.textContent).toContain(
      'facturador-relay-v2\nwsfe-homo\n"http://ar.gov.afip.dif.FEV1/FEDummy"\n1796500000000\nd2d601801a1fad152b4e8adf4d4a5888415920baffce55b27a8d17a250fec9f2',
    );
    expect([...panel.querySelectorAll('h3')].map((h) => h.textContent?.trim())).toEqual(['Encabezados agregados', 'Texto firmado']);
  });

  it('demo shows credentials in clear', async () => {
    const f = await render();
    await openTab(f, 'Respuesta');
    expect(f.el.querySelector('[role="tabpanel"]')!.textContent).toContain(token);
    expect(f.el.querySelector('input[type="checkbox"]')).toBeNull();
  });

  /** The same login, recorded as if it had gone through the relay to real AFIP. */
  async function realRecorder(): Promise<{ real: DebugRecorder; token: string }> {
    const real = new DebugRecorder();
    const wsaa = new WsaaClient(real.wrap(sim, () => 'relay → wsaahomo.afip.gov.ar'), new MemCache());
    return { real, token: (await wsaa.getTicket('homo', id, 'wsfe')).token };
  }

  it('real masks the token, including the escaped one, until "Mostrar credenciales"', async () => {
    current.set('real');
    const { real, token } = await realRecorder();
    TestBed.overrideProvider(AfipContext, { useValue: { recorder: real, simulator: signal(null) } });
    const f = await render();
    await openTab(f, 'Respuesta');
    const panel = () => f.el.querySelector('[role="tabpanel"]')!.textContent!;
    expect(panel()).not.toContain(token);
    expect(panel()).toContain('•••• (oculto)');
    const box = f.el.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(box.closest('label')?.textContent?.trim()).toBe('Mostrar credenciales');
    box.click();
    f.fixture.detectChanges();
    expect(panel()).toContain(token);
  });

  it('I2: a real exchange stays masked after switching to the demo (masking is decided per exchange)', async () => {
    const { real, token } = await realRecorder();
    current.set('demo');
    TestBed.overrideProvider(AfipContext, { useValue: { recorder: real, simulator: signal(sim) } });
    const f = await render();
    await openTab(f, 'Respuesta');
    const panel = f.el.querySelector('[role="tabpanel"]')!.textContent!;
    expect(panel).not.toContain(token);
    expect(panel).toContain('•••• (oculto)');
    expect(f.el.querySelector('input[type="checkbox"]')).not.toBeNull();
  });

  it('has the footer, a named region, the simulator buttons in demo, and Escape closes it', async () => {
    const f = await render();
    const region = f.el.querySelector('[role="region"]')!;
    expect(region.getAttribute('aria-label')).toBeTruthy();
    expect(f.el.querySelector('footer')!.textContent!.trim()).toBe('Nunca salió del navegador: clave privada (no exportable).');
    expect([...f.el.querySelectorAll('.sim button')].map((b) => b.textContent?.trim())).toEqual(['Simular rechazo', 'Simular caída']);

    const ui = TestBed.inject(DebugUi);
    ui.open.set(true);
    region.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(ui.open()).toBe(false);
  });

  it('the simulator buttons arm the simulator', async () => {
    const f = await render();
    const spyReject = vi.spyOn(sim, 'rejectNext');
    const spyFail = vi.spyOn(sim, 'failNext');
    const [reject, fail] = [...f.el.querySelectorAll<HTMLButtonElement>('.sim button')];
    reject.click();
    fail.click();
    expect(spyReject).toHaveBeenCalledWith();
    expect(spyFail).toHaveBeenCalledWith('after');
  });

  it('real has no simulator section', async () => {
    current.set('real');
    TestBed.overrideProvider(AfipContext, { useValue: { recorder, simulator: signal(null) } });
    const f = await render();
    expect(f.el.querySelector('.sim')).toBeNull();
  });

  it('the handle resizes with the arrow keys between 30% and 80%', async () => {
    const f = await render();
    const handle = f.el.querySelector<HTMLElement>('[role="separator"]')!;
    const press = (key: string) => {
      handle.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      f.fixture.detectChanges();
      return Number(handle.getAttribute('aria-valuenow'));
    };
    const start = Number(handle.getAttribute('aria-valuenow'));
    expect(press('ArrowUp')).toBe(start + 5);
    expect(press('End')).toBe(80);
    expect(press('ArrowUp')).toBe(80);
    expect(press('Home')).toBe(30);
    expect(press('ArrowDown')).toBe(30);
    expect(handle.getAttribute('aria-valuemin')).toBe('30');
    expect(handle.getAttribute('aria-valuemax')).toBe('80');
  });

  it('tabs move with the arrow keys', async () => {
    const f = await render();
    const list = f.el.querySelector('[role="tablist"]')!;
    list.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    f.fixture.detectChanges();
    expect(f.el.querySelector('[role="tab"][aria-selected="true"]')!.textContent!.trim()).toBe('Respuesta');
  });
});
