import 'fake-indexeddb/auto';
import { TestBed } from '@angular/core/testing';
import axe from 'axe-core';
import { KEY_STORE } from '../../core/key-store-token';
import { WorkspaceService } from '../../core/workspace';
import { createSelfSignedCertificate } from '../../crypto/certificates';
import { KeyStore } from '../../crypto/key-store';
import { exportPkcs8, generateExtractableKeyPair } from '../../crypto/keys';
import { derToPem } from '../../crypto/pem';
import { Database } from '../../data/database';
import { MemoryDb, openMemoryDb } from '../../data/memory-db.spec-util';
import { DEMO_COMPANY } from '../../data/seed-demo';
import { KeyDerivationError } from '../../crypto/argon2';
import { CertificateSetup } from './certificate-setup';
import { CertificateWizard, problemText } from './certificate-wizard';

const PASS = 'clave-segura-123';

/** jsdom has no layout or canvas, so color contrast is left to the browser audit (npm run audit:axe, light and dark). */
async function axeViolations(el: HTMLElement): Promise<string[]> {
  const result = await axe.run(el, {
    runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] },
    rules: { 'color-contrast': { enabled: false } },
  });
  return result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html).join(' | ')}`);
}

describe('CertificateWizard: key recovery after a restore (M4)', () => {
  let mem: MemoryDb;
  let keyStore: KeyStore;
  let seq = 0;

  beforeAll(async () => {
    mem = await openMemoryDb();
  });
  afterAll(() => mem.close());

  beforeEach(async () => {
    await mem.reset();
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined, removeItem: () => undefined });
    keyStore = new KeyStore(`facturador-keys-wizard-${++seq}`);
    TestBed.configureTestingModule({ providers: [{ provide: KEY_STORE, useValue: keyStore }] });
    const db = TestBed.inject(Database);
    vi.spyOn(db, 'open').mockImplementation(async () => db.openWith(mem.db));
    await TestBed.inject(WorkspaceService).choose('demo');
    await keyStore.delete('demo');
    await mem.pg.query('delete from backup_secret');
    // An identity with its backup copy, then the device key is gone (as after a restore that dropped it).
    const pair = await generateExtractableKeyPair();
    const cert = await createSelfSignedCertificate(pair, { cuit: DEMO_COMPANY.cuit, razonSocial: DEMO_COMPANY.razonSocial, alias: 'facturador' });
    await TestBed.inject(CertificateSetup).importKeyAndCertificate(derToPem(await exportPkcs8(pair.privateKey), 'PRIVATE KEY'), cert, PASS);
    await keyStore.delete('demo');
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function render() {
    const fixture = TestBed.createComponent(CertificateWizard);
    const el = fixture.nativeElement as HTMLElement;
    await vi.waitFor(() => {
      fixture.detectChanges();
      if (!el.querySelector('#wizard-step-title')) throw new Error('loading');
    });
    return { fixture, el };
  }

  it('offers "Recuperar con la contraseña del backup" and recovers the key with it', async () => {
    const { fixture, el } = await render();
    expect(el.querySelector('#wizard-step-title')!.textContent!.trim()).toBe('Recuperar con la contraseña del backup');
    const input = el.querySelector<HTMLInputElement>('#cw-recover')!;
    const submit = () => input.closest('form')!.requestSubmit();
    // The page refreshes the sync state when a certificate becomes active (the waiting note goes at once).
    const activated = vi.fn();
    fixture.componentInstance.activated.subscribe(activated);

    input.value = 'otra-frase-cualquiera';
    submit();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(el.querySelector('#cw-recover-error')!.textContent).toMatch(/no es correcta/);
    });
    expect(input.getAttribute('aria-invalid')).toBe('true');

    input.value = PASS;
    submit();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(el.querySelector('#cw-recover')).toBeNull();
    });
    expect(await TestBed.inject(CertificateSetup).status()).toBe('ready');
    expect((await keyStore.get('demo'))?.privateKey.extractable).toBe(false);
    expect(activated).toHaveBeenCalledTimes(1);
  });

  it('"Recuperar clave" says "Recuperando la clave…" while it works', async () => {
    const { fixture, el } = await render();
    let finish!: () => void;
    vi.spyOn(TestBed.inject(CertificateSetup), 'restoreFromBackup').mockImplementationOnce(
      () => new Promise<void>((resolve) => (finish = resolve)),
    );
    const input = el.querySelector<HTMLInputElement>('#cw-recover')!;
    const button = () => input.closest('form')!.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(button().textContent!.trim()).toBe('Recuperar clave');
    input.value = PASS;
    input.closest('form')!.requestSubmit();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(button().textContent!.trim()).toBe('Recuperando la clave…');
    });
    expect(button().disabled).toBe(true);
    finish();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(button().textContent!.trim()).toBe('Recuperar clave');
    });
    expect(button().disabled).toBe(false);
  });

  it('shows one Spanish sentence, and stays axe clean, when this device cannot run Argon2id at all', async () => {
    const { fixture, el } = await render();
    // The worker cannot start, and on this thread hash-wasm cannot get its 64 MiB.
    vi.stubGlobal(
      'Worker',
      class {
        constructor() {
          throw new DOMException('blocked', 'SecurityError');
        }
      },
    );
    vi.spyOn(WebAssembly, 'instantiate').mockRejectedValue(new RangeError('Invalid typed array length: 67109888'));
    const input = el.querySelector<HTMLInputElement>('#cw-recover')!;
    input.value = PASS;
    input.closest('form')!.requestSubmit();
    const sentence =
      'Este dispositivo no pudo proteger la clave con la frase de acceso. Cerrá otras pestañas o apps y probá de nuevo.';
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(el.querySelector('#cw-recover-error')!.textContent!.trim()).toBe(sentence);
    });
    expect(el.textContent).not.toMatch(/RangeError|Invalid typed array|SecurityError/);
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(await TestBed.inject(CertificateSetup).status()).toBe('none');
    expect(await axeViolations(el)).toEqual([]);
  });

  it('"Recuperando la clave…" is announced: the form has a status line that says it while the key is recovered', async () => {
    const { fixture, el } = await render();
    let finish!: () => void;
    vi.spyOn(TestBed.inject(CertificateSetup), 'restoreFromBackup').mockImplementationOnce(
      () => new Promise<void>((resolve) => (finish = resolve)),
    );
    const input = el.querySelector<HTMLInputElement>('#cw-recover')!;
    const status = () => input.closest('form')!.querySelector('[role="status"]');
    expect(status()).not.toBeNull();
    expect(status()!.textContent!.trim()).toBe('');
    input.value = PASS;
    input.closest('form')!.requestSubmit();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(status()!.textContent!.trim()).toBe('Recuperando la clave…');
    });
    expect(await axeViolations(el)).toEqual([]);
    finish();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(status()!.textContent!.trim()).toBe('');
    });
  });

  it('"Generando clave…" is announced on the passphrase step while the key and CSR are made', async () => {
    await mem.pg.query('delete from backup_secret');
    const { fixture, el } = await render();
    el.querySelector<HTMLInputElement>('#mode-generate')!.click();
    el.querySelector<HTMLFormElement>('form')!.requestSubmit();
    await vi.waitFor(() => {
      fixture.detectChanges();
      if (!el.querySelector('#cw-pass')) throw new Error('not yet');
    });
    let finish!: (pem: string) => void;
    vi.spyOn(TestBed.inject(CertificateSetup), 'generateKeyAndCsr').mockImplementationOnce(
      () => new Promise<string>((resolve) => (finish = resolve)),
    );
    const type = (id: string, value: string) => {
      const input = el.querySelector<HTMLInputElement>(id)!;
      input.value = value;
      input.dispatchEvent(new Event('input'));
    };
    type('#cw-alias', 'facturador');
    type('#cw-pass', PASS);
    type('#cw-confirm', PASS);
    fixture.detectChanges();
    const form = el.querySelector<HTMLInputElement>('#cw-pass')!.closest('form')!;
    const status = () => form.querySelector('[role="status"]');
    expect(status()?.textContent!.trim()).toBe('');
    form.requestSubmit();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(status()!.textContent!.trim()).toBe('Generando clave…');
    });
    finish('-----BEGIN CERTIFICATE REQUEST-----\nMA==\n-----END CERTIFICATE REQUEST-----\n');
  });

  it('problemText keeps the app\'s Spanish messages and maps anything else to one generic Spanish sentence', () => {
    const generic = 'No se pudo completar la operación. Probá de nuevo.';
    expect(problemText(new Error('La clave privada no es una clave RSA válida.'))).toBe('La clave privada no es una clave RSA válida.');
    expect(problemText(new Error('Formato de clave cifrada no soportado'))).toBe('Formato de clave cifrada no soportado');
    expect(problemText(new Error('El CMS no es SignedData'))).toBe('El CMS no es SignedData');
    expect(problemText(new KeyDerivationError())).toBe(new KeyDerivationError().message);
    expect(problemText(new DOMException('blocked', 'SecurityError'))).toBe(
      'El navegador no pudo completar la operación (SecurityError). Probá de nuevo.',
    );
    // A library's or the browser's own words never reach the screen.
    expect(problemText(new Error("Object's schema was not verified against input data for Certificate"))).toBe(generic);
    expect(problemText(new TypeError('Failed to fetch dynamically imported module'))).toBe(generic);
    expect(problemText(new RangeError('Invalid typed array length: 67109888'))).toBe(generic);
    expect(problemText(new Error(''))).toBe(generic);
    expect(problemText('boom')).toBe(generic);
    expect(problemText(null)).toBe(generic);
  });

  it('is not offered without a key copy', async () => {
    await mem.pg.query('delete from backup_secret');
    const { el } = await render();
    expect(el.querySelector('#cw-recover')).toBeNull();
    expect(el.querySelector('#wizard-step-title')!.textContent!.trim()).toBe('¿Cómo querés obtener el certificado?');
  });
});
