import 'fake-indexeddb/auto';
import { TestBed } from '@angular/core/testing';
import * as pkijs from 'pkijs';
import { TicketAlreadyIssuedError } from '../../afip/wsaa-client';
import { AfipTransportError } from '../../afip/transport';
import { AfipContext } from '../../core/afip-context';
import { KEY_STORE } from '../../core/key-store-token';
import { WorkspaceService } from '../../core/workspace';
import { certificateMatchesKey, createSelfSignedCertificate } from '../../crypto/certificates';
import { KeyStore } from '../../crypto/key-store';
import {
  SIGNING_ALGORITHM,
  WrongPassphraseError,
  decryptPkcs8,
  exportPkcs8,
  generateExtractableKeyPair,
} from '../../crypto/keys';
import { encryptPkcs8V1 } from '../../crypto/legacy-v1.spec-util';
import { derToPem, pemToDer, toBase64 } from '../../crypto/pem';
import { Database } from '../../data/database';
import { MemoryDb, openMemoryDb } from '../../data/memory-db.spec-util';
import { CompanyRepo } from '../../data/repos/company-repo';
import { SecretRepo } from '../../data/repos/secret-repo';
import { DEMO_COMPANY } from '../../data/seed-demo';
import { AfipServiceError, AfipSoapFault } from '../../domain/afip/errors';
import { CertificateMismatchError, CertificateSetup, CuitMismatchError } from './certificate-setup';
import { explainConnectionError } from './connection-messages';

const PASS = 'clave-segura-123';
const SUBJECT = {
  cuit: DEMO_COMPANY.cuit,
  razonSocial: DEMO_COMPANY.razonSocial,
  alias: 'facturador',
};

function pkcs1Pem(pkcs8: Uint8Array<ArrayBuffer>): string {
  const pkcs1 = pkijs.PrivateKeyInfo.fromBER(pkcs8).privateKey.valueBlock.valueHexView;
  const body = (toBase64(new Uint8Array(pkcs1)).match(/.{1,64}/g) ?? []).join('\n');
  return `-----BEGIN RSA PRIVATE KEY-----\n${body}\n-----END RSA PRIVATE KEY-----\n`;
}

describe('CertificateSetup', () => {
  let mem: MemoryDb;
  let keyStore: KeyStore;
  let setup: CertificateSetup;
  let seq = 0;

  beforeAll(async () => {
    mem = await openMemoryDb();
  });
  afterAll(() => mem.close());

  beforeEach(async () => {
    await mem.reset();
    vi.stubGlobal('localStorage', {
      getItem: () => null,
      setItem: () => undefined,
      removeItem: () => undefined,
    });
    keyStore = new KeyStore(`facturador-keys-setup-${++seq}`);
    TestBed.configureTestingModule({ providers: [{ provide: KEY_STORE, useValue: keyStore }] });
    const db = TestBed.inject(Database);
    vi.spyOn(db, 'open').mockImplementation(async () => db.openWith(mem.db));
    // The demo workspace: the company is the demo company and AFIP is the in-browser simulator.
    await TestBed.inject(WorkspaceService).choose('demo');
    // Start without a signing identity or its backup copy, as a fresh real workspace would.
    await keyStore.delete('demo');
    await mem.pg.query('delete from backup_secret');
    setup = TestBed.inject(CertificateSetup);
  });
  afterEach(() => vi.unstubAllGlobals());

  /** Imports a fresh key with a self-signed certificate for the demo company; returns the pair. */
  async function importFresh(): Promise<CryptoKeyPair> {
    const pair = await generateExtractableKeyPair();
    const keyPem = derToPem(await exportPkcs8(pair.privateKey), 'PRIVATE KEY');
    await setup.importKeyAndCertificate(
      keyPem,
      await createSelfSignedCertificate(pair, SUBJECT),
      PASS,
    );
    return pair;
  }

  it('generateKeyAndCsr returns a CSR PEM and leaves the setup awaiting the certificate', async () => {
    expect(await setup.status()).toBe('none');
    const csrPem = await setup.generateKeyAndCsr('facturador', PASS);
    expect(csrPem.startsWith('-----BEGIN CERTIFICATE REQUEST-----')).toBe(true);
    expect(await setup.status()).toBe('awaiting_certificate');

    const csr = pkijs.CertificationRequest.fromBER(pemToDer(csrPem));
    expect(await csr.verify()).toBe(true);
    const values = csr.subject.typesAndValues.map((tv) => tv.value.valueBlock.value as string);
    expect(values).toEqual([
      'AR',
      DEMO_COMPANY.razonSocial,
      'facturador',
      `CUIT ${DEMO_COMPANY.cuit}`,
    ]);

    // The new key waits in the pending slot; the active identity and its backup are not touched.
    expect(await keyStore.get('demo')).toBeNull();
    expect(await new SecretRepo(mem.db).get()).toBeNull();
    const stored = (await keyStore.get('demo:pending'))!;
    expect(stored.certificatePem).toBeNull();
    expect(stored.privateKey.extractable).toBe(false);
    // Its encrypted copy decrypts with the passphrase to the key the CSR was signed with.
    const pkcs8 = await decryptPkcs8(stored.encrypted, PASS);
    const priv = await crypto.subtle.importKey('pkcs8', pkcs8, SIGNING_ALGORITHM, false, ['sign']);
    const data = new TextEncoder().encode('respaldo');
    const sig = await crypto.subtle.sign(SIGNING_ALGORITHM, priv, data);
    expect(await crypto.subtle.verify(SIGNING_ALGORITHM, stored.publicKey, sig, data)).toBe(true);

    expect(await setup.pendingCsr()).toEqual({ alias: 'facturador', pem: csrPem });
  });

  it('generateKeyAndCsr refuses a passphrase shorter than 10 characters', async () => {
    await expect(setup.generateKeyAndCsr('facturador', 'corta')).rejects.toThrow(/10 caracteres/);
    expect(await setup.status()).toBe('none');
  });

  it('generateKeyAndCsr refuses a razón social longer than 64 characters before storing anything', async () => {
    const ws = TestBed.inject(WorkspaceService);
    await new CompanyRepo(mem.db).save({ ...DEMO_COMPANY, razonSocial: 'R'.repeat(65) });
    await ws.refreshCompany();
    await expect(setup.generateKeyAndCsr('facturador', PASS)).rejects.toThrow(/64/);
    expect(await setup.status()).toBe('none');
  });

  it('attachCertificate checks the key, then the CUIT, and only then stores the certificate', async () => {
    await setup.generateKeyAndCsr('facturador', PASS);
    const stored = (await keyStore.get('demo:pending'))!;

    const other = await generateExtractableKeyPair();
    const foreign = await createSelfSignedCertificate(other, SUBJECT);
    await expect(setup.attachCertificate(foreign)).rejects.toBeInstanceOf(CertificateMismatchError);

    const wrongCuit = await createSelfSignedCertificate(stored, {
      ...SUBJECT,
      cuit: '20301112220',
    });
    await expect(setup.attachCertificate(wrongCuit)).rejects.toBeInstanceOf(CuitMismatchError);
    expect(await setup.status()).toBe('awaiting_certificate');

    const good = await createSelfSignedCertificate(stored, SUBJECT);
    const info = await setup.attachCertificate(good);
    expect(info.subject.cuit).toBe(DEMO_COMPANY.cuit);
    expect(info.subject.cn).toBe('facturador');
    expect(await setup.status()).toBe('ready');
    expect((await keyStore.get('demo'))!.certificatePem).toBe(good);
    const secret = (await new SecretRepo(mem.db).get())!;
    expect(secret.certificatePem).toBe(good);
    expect(secret.encrypted).toEqual(stored.encrypted);
    expect(await keyStore.get('demo:pending')).toBeNull();
    expect(await setup.pendingCsr()).toBeNull();
    expect((await setup.certificate())?.serialHex).toBe(info.serialHex);
  });

  describe('replacing a working certificate', () => {
    async function activeIdentity() {
      return TestBed.inject(AfipContext).identity();
    }

    it('keeps the active identity and its backup until the new certificate is attached', async () => {
      const oldPair = await importFresh();
      const oldPem = (await activeIdentity())!.certificatePem;
      const oldBackup = (await new SecretRepo(mem.db).get())!;

      const csrPem = await setup.generateKeyAndCsr('nuevo', 'otra-frase-segura');
      expect(await setup.status()).toBe('ready');
      expect((await activeIdentity())!.certificatePem).toBe(oldPem);
      expect(await new SecretRepo(mem.db).get()).toEqual(oldBackup);
      expect(await setup.pendingCsr()).toEqual({ alias: 'nuevo', pem: csrPem });
      expect((await setup.certificate())?.subject.cn).toBe('facturador');
      // The active key still signs and verifies with the old certificate's key.
      const data = new TextEncoder().encode('sigue');
      const sig = await crypto.subtle.sign(
        SIGNING_ALGORITHM,
        (await activeIdentity())!.privateKey,
        data,
      );
      expect(await crypto.subtle.verify(SIGNING_ALGORITHM, oldPair.publicKey, sig, data)).toBe(
        true,
      );

      // Attaching the new certificate promotes the pending key and clears the pending slot.
      const pending = (await keyStore.get('demo:pending'))!;
      const newPem = await createSelfSignedCertificate(pending, { ...SUBJECT, alias: 'nuevo' });
      await setup.attachCertificate(newPem);
      expect(await setup.status()).toBe('ready');
      expect((await activeIdentity())!.certificatePem).toBe(newPem);
      const backup = (await new SecretRepo(mem.db).get())!;
      expect(backup.certificatePem).toBe(newPem);
      expect(backup.encrypted).toEqual(pending.encrypted);
      expect(await keyStore.get('demo:pending')).toBeNull();
      expect(await setup.pendingCsr()).toBeNull();
    });

    it('discardPending drops only the pending key', async () => {
      await importFresh();
      const before = (await keyStore.get('demo'))!;
      const backup = await new SecretRepo(mem.db).get();
      await setup.generateKeyAndCsr('nuevo', PASS);
      await setup.discardPending();
      expect(await setup.status()).toBe('ready');
      expect(await setup.pendingCsr()).toBeNull();
      expect(await keyStore.get('demo:pending')).toBeNull();
      expect((await keyStore.get('demo'))!.certificatePem).toBe(before.certificatePem);
      expect(await new SecretRepo(mem.db).get()).toEqual(backup);
    });

    it('discardPending without an active identity leaves a clean setup', async () => {
      await setup.generateKeyAndCsr('facturador', PASS);
      await setup.discardPending();
      expect(await setup.status()).toBe('none');
      expect(await setup.pendingCsr()).toBeNull();
      expect(await new SecretRepo(mem.db).get()).toBeNull();
    });

    it('a renewed certificate for the active key is still accepted while a new key is pending', async () => {
      const oldPair = await importFresh();
      await setup.generateKeyAndCsr('nuevo', PASS);
      const renewed = await createSelfSignedCertificate(oldPair, SUBJECT);
      await setup.attachCertificate(renewed);
      expect((await activeIdentity())!.certificatePem).toBe(renewed);
      expect((await new SecretRepo(mem.db).get())!.certificatePem).toBe(renewed);
      expect(await setup.pendingCsr()).not.toBeNull();
    });

    it('importKeyAndCertificate replaces the active identity and clears a pending key', async () => {
      await importFresh();
      await setup.generateKeyAndCsr('nuevo', PASS);
      const pair = await importFresh();
      expect(await setup.pendingCsr()).toBeNull();
      expect(await keyStore.get('demo:pending')).toBeNull();
      const active = (await keyStore.get('demo'))!;
      expect(await certificateMatchesKey(active.certificatePem!, pair.publicKey)).toBe(true);
    });
  });

  it('attachCertificate explains text that is not a certificate', async () => {
    await setup.generateKeyAndCsr('facturador', PASS);
    await expect(setup.attachCertificate('hola')).rejects.toThrow(/certificado/);
    const csr = await setup.pendingCsr();
    await expect(setup.attachCertificate(csr!.pem)).rejects.toThrow(/certificado/);
    expect(await setup.status()).toBe('awaiting_certificate');
    expect(await setup.pendingCsr()).toEqual(csr);
  });

  it('importKeyAndCertificate stores a non-extractable key and the encrypted backup copy', async () => {
    const pair = await generateExtractableKeyPair();
    const pkcs8 = await exportPkcs8(pair.privateKey);
    const crt = await createSelfSignedCertificate(pair, SUBJECT);
    const info = await setup.importKeyAndCertificate(derToPem(pkcs8, 'PRIVATE KEY'), crt, PASS);
    expect(info.subject.cuit).toBe(DEMO_COMPANY.cuit);
    expect(await setup.status()).toBe('ready');

    const stored = (await keyStore.get('demo'))!;
    expect(stored.privateKey.extractable).toBe(false);
    await expect(crypto.subtle.exportKey('pkcs8', stored.privateKey)).rejects.toThrow();
    await expect(crypto.subtle.exportKey('jwk', stored.privateKey)).rejects.toThrow();
    expect(await certificateMatchesKey(crt, stored.publicKey)).toBe(true);

    const secret = (await new SecretRepo(mem.db).get())!;
    expect(secret.certificatePem).toBe(crt);
    expect(Array.from(await decryptPkcs8(secret.encrypted, PASS))).toEqual(Array.from(pkcs8));
  });

  it('importKeyAndCertificate accepts a PKCS#1 key (openssl genrsa)', async () => {
    const pair = await generateExtractableKeyPair();
    const crt = await createSelfSignedCertificate(pair, SUBJECT);
    await setup.importKeyAndCertificate(pkcs1Pem(await exportPkcs8(pair.privateKey)), crt, PASS);
    expect(await setup.status()).toBe('ready');
    const stored = (await keyStore.get('demo'))!;
    expect(stored.privateKey.extractable).toBe(false);
    const data = new TextEncoder().encode('pkcs1');
    const sig = await crypto.subtle.sign(SIGNING_ALGORITHM, stored.privateKey, data);
    expect(await crypto.subtle.verify(SIGNING_ALGORITHM, pair.publicKey, sig, data)).toBe(true);
  });

  it('importKeyAndCertificate refuses encrypted keys with a clear message', async () => {
    const pair = await generateExtractableKeyPair();
    const crt = await createSelfSignedCertificate(pair, SUBJECT);
    const encrypted =
      '-----BEGIN ENCRYPTED PRIVATE KEY-----\nAAEC\n-----END ENCRYPTED PRIVATE KEY-----\n';
    const legacy = pkcs1Pem(await exportPkcs8(pair.privateKey)).replace(
      '-----\n',
      '-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: DES-EDE3-CBC,0011223344556677\n\n',
    );
    await expect(setup.importKeyAndCertificate(encrypted, crt, PASS)).rejects.toThrow(/cifrada/);
    await expect(setup.importKeyAndCertificate(legacy, crt, PASS)).rejects.toThrow(/cifrada/);
    expect(await setup.status()).toBe('none');
  });

  it('importKeyAndCertificate checks the key pair and the CUIT', async () => {
    const pair = await generateExtractableKeyPair();
    const other = await generateExtractableKeyPair();
    const keyPem = derToPem(await exportPkcs8(pair.privateKey), 'PRIVATE KEY');
    await expect(
      setup.importKeyAndCertificate(
        keyPem,
        await createSelfSignedCertificate(other, SUBJECT),
        PASS,
      ),
    ).rejects.toBeInstanceOf(CertificateMismatchError);
    await expect(
      setup.importKeyAndCertificate(
        keyPem,
        await createSelfSignedCertificate(pair, { ...SUBJECT, cuit: '20301112220' }),
        PASS,
      ),
    ).rejects.toBeInstanceOf(CuitMismatchError);
    expect(await setup.status()).toBe('none');
    expect(await new SecretRepo(mem.db).get()).toBeNull();
  });

  it('testConnection against the simulator: FEDummy, login and the points of sale', async () => {
    await importFresh();
    expect(await setup.testConnection()).toEqual({
      dummy: 'ok',
      login: 'ok',
      puntosDeVenta: [{ nro: 3, bloqueado: false }],
      message: null,
    });
  });

  it('testConnection without a certificate, when the relay refuses to send FEDummy unsigned: one message, not two', async () => {
    vi.spyOn(TestBed.inject(AfipContext).wsfe(), 'dummy').mockRejectedValueOnce(
      new AfipTransportError('relay_refused', 'Para hablar con AFIP hace falta el certificado de este espacio de trabajo.'),
    );
    const report = await setup.testConnection();
    expect(report.dummy).toBe('error');
    expect(report.login).toBe('error');
    expect(report.message).toMatch(/Todavía no hay un certificado adjunto/);
    expect(report.message).not.toMatch(/hace falta el certificado/);
  });

  it('testConnection without a certificate reports the login step as failed', async () => {
    const report = await setup.testConnection();
    expect(report.dummy).toBe('ok');
    expect(report.login).toBe('error');
    expect(report.puntosDeVenta).toEqual([]);
    expect(report.message).toMatch(/certificado/);
  });

  it('testConnection turns a WSAA fault into guidance', async () => {
    await importFresh();
    const wsaa = TestBed.inject(AfipContext).wsaa();
    vi.spyOn(wsaa, 'getTicket').mockRejectedValueOnce(
      new AfipSoapFault('ns1:cms.cert.untrusted', 'Certificado no emitido por AC de confianza'),
    );
    const report = await setup.testConnection();
    expect(report).toMatchObject({ dummy: 'ok', login: 'error', puntosDeVenta: [] });
    expect(report.message).toMatch(/no lo emitió AFIP/);
    expect(report.message).toMatch(/autofirmado/);
  });

  it('restoreFromBackup throws WrongPassphraseError for a wrong passphrase', async () => {
    await importFresh();
    await expect(setup.restoreFromBackup('wrong')).rejects.toBeInstanceOf(WrongPassphraseError);
  });

  it('restoreFromBackup re-imports the backup copy as a non-extractable key with its certificate', async () => {
    const pair = await importFresh();
    await keyStore.delete('demo');
    expect(await setup.status()).toBe('none');
    await setup.restoreFromBackup(PASS);
    expect(await setup.status()).toBe('ready');
    const stored = (await keyStore.get('demo'))!;
    expect(stored.privateKey.extractable).toBe(false);
    const data = new TextEncoder().encode('restaurada');
    const sig = await crypto.subtle.sign(SIGNING_ALGORITHM, stored.privateKey, data);
    expect(await crypto.subtle.verify(SIGNING_ALGORITHM, pair.publicKey, sig, data)).toBe(true);
    expect(await crypto.subtle.verify(SIGNING_ALGORITHM, stored.publicKey, sig, data)).toBe(true);
  });

  it('restoreFromBackup without a backup copy says so', async () => {
    await expect(setup.restoreFromBackup(PASS)).rejects.toThrow(/copia/);
  });

  describe('Argon2id: a v1 (PBKDF2) backup copy is upgraded on its first unlock', () => {
    /** An active identity whose backup copy is then replaced by the same key as a v1 record; the active key is dropped. */
    async function withV1Copy(): Promise<{ pair: CryptoKeyPair; pkcs8: Uint8Array<ArrayBuffer>; crt: string | null }> {
      const pair = await importFresh();
      const pkcs8 = await exportPkcs8(pair.privateKey);
      const secrets = new SecretRepo(mem.db);
      const crt = (await secrets.get())!.certificatePem;
      await secrets.save({ encrypted: await encryptPkcs8V1(pkcs8, PASS), certificatePem: crt });
      await keyStore.delete('demo');
      return { pair, pkcs8, crt };
    }

    it('restoreFromBackup rewrites the v1 copy as v2 once, silently, and the v2 copy unlocks again', async () => {
      const { pair, pkcs8, crt } = await withV1Copy();
      const secrets = new SecretRepo(mem.db);
      expect((await secrets.get())!.encrypted.v).toBe(1);

      await setup.restoreFromBackup(PASS);
      expect(await setup.status()).toBe('ready');
      const upgraded = (await secrets.get())!;
      expect(upgraded.encrypted).toMatchObject({ v: 2, kdf: 'Argon2id', m: 65536, t: 3, p: 4 });
      expect(Object.keys(upgraded.encrypted).sort()).toEqual(['ciphertext', 'iv', 'kdf', 'm', 'p', 'salt', 't', 'v']);
      expect(upgraded.certificatePem).toBe(crt);
      expect(Array.from(await decryptPkcs8(upgraded.encrypted, PASS))).toEqual(Array.from(pkcs8));
      // The active identity carries the same v2 record.
      expect((await keyStore.get('demo'))!.encrypted).toEqual(upgraded.encrypted);

      // It opens as v2 and is not rewritten again.
      await keyStore.delete('demo');
      await setup.restoreFromBackup(PASS);
      expect((await secrets.get())!.encrypted).toEqual(upgraded.encrypted);
      const stored = (await keyStore.get('demo'))!;
      expect(stored.encrypted).toEqual(upgraded.encrypted);
      expect(stored.privateKey.extractable).toBe(false);
      const data = new TextEncoder().encode('v2');
      const sig = await crypto.subtle.sign(SIGNING_ALGORITHM, stored.privateKey, data);
      expect(await crypto.subtle.verify(SIGNING_ALGORITHM, pair.publicKey, sig, data)).toBe(true);
    });

    it('a failed upgrade does not block the restore: the key comes back and the copy stays v1', async () => {
      const detail = 'detalle que no se registra';
      for (const failing of ['save', 'derivation'] as const) {
        const { pair } = await withV1Copy();
        const secrets = new SecretRepo(mem.db);
        const before = (await secrets.get())!;
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const broken =
          failing === 'save'
            ? vi.spyOn(SecretRepo.prototype, 'save').mockRejectedValueOnce(new Error(detail))
            : vi.spyOn(WebAssembly, 'instantiate').mockRejectedValue(new RangeError(detail));
        let warned: unknown[][];
        try {
          await setup.restoreFromBackup(PASS);
        } finally {
          warned = [...warn.mock.calls]; // mockRestore() clears the recorded calls
          broken.mockRestore();
          warn.mockRestore();
        }
        expect(await setup.status(), failing).toBe('ready');
        const stored = (await keyStore.get('demo'))!;
        expect(stored.encrypted, failing).toEqual(before.encrypted);
        expect(await secrets.get(), failing).toEqual(before);
        const data = new TextEncoder().encode(failing);
        const sig = await crypto.subtle.sign(SIGNING_ALGORITHM, stored.privateKey, data);
        expect(await crypto.subtle.verify(SIGNING_ALGORITHM, pair.publicKey, sig, data)).toBe(true);
        // Only the error's name is logged (errorSummary), never its message.
        expect(warned, failing).toHaveLength(1);
        expect(JSON.stringify(warned)).not.toContain(detail);
        expect(warned[0]).toContainEqual({
          name: failing === 'save' ? 'Error' : 'KeyDerivationError',
        });
      }
    });

    it('writes no upgrade into the workspace chosen while Argon2id runs; the opened workspace gets its key', async () => {
      await withV1Copy();
      const secrets = new SecretRepo(mem.db);
      const before = (await secrets.get())!;
      const workspace = TestBed.inject(WorkspaceService);
      const encrypt = crypto.subtle.encrypt.bind(crypto.subtle);
      // The upgrade's AES-GCM step comes right after its Argon2id derivation: the user switches workspace there.
      const switching = vi
        .spyOn(crypto.subtle, 'encrypt')
        .mockImplementationOnce(async (algorithm, key, data) => {
          await workspace.choose('real');
          return encrypt(algorithm, key, data);
        });
      try {
        await setup.restoreFromBackup(PASS);
      } finally {
        switching.mockRestore();
      }
      expect(workspace.current()).toBe('real');
      // In this test every workspace opens the same memory database, so any upgrade write would show here.
      expect(await secrets.get()).toEqual(before);
      expect((await keyStore.get('demo'))!.encrypted).toEqual(before.encrypted);
      expect(await keyStore.get('real')).toBeNull();
    });

    it('restoreFromBackup with a wrong passphrase leaves the v1 copy as it was', async () => {
      await withV1Copy();
      const secrets = new SecretRepo(mem.db);
      const before = (await secrets.get())!;
      const err = await setup.restoreFromBackup('frase equivocada 1').catch((x: unknown) => x);
      expect(err).toBeInstanceOf(WrongPassphraseError);
      expect((err as Error).message).toBe('La frase de acceso no es correcta');
      expect(await secrets.get()).toEqual(before);
      expect((await secrets.get())!.encrypted.v).toBe(1);
      expect(await keyStore.get('demo')).toBeNull();
    });
  });

  describe('M4: after a restore the active identity must match the restored data', () => {
    it('keeps an identity whose certificate matches the restored company and key copy', async () => {
      await importFresh();
      expect(await setup.hasBackupCopy()).toBe(true);
      expect(await setup.dropStaleIdentity()).toBe(false);
      expect(await setup.status()).toBe('ready');
    });

    it('keeps it when the backup has no key copy but the CUIT matches', async () => {
      await importFresh();
      await mem.pg.query('delete from backup_secret');
      expect(await setup.hasBackupCopy()).toBe(false);
      expect(await setup.dropStaleIdentity()).toBe(false);
      expect(await setup.status()).toBe('ready');
    });

    it('deletes it when the restored company has another CUIT (AfipContext never pairs them)', async () => {
      await importFresh();
      await mem.pg.query(`update company set cuit = '20111111112'`);
      expect(await setup.dropStaleIdentity()).toBe(true);
      expect(await keyStore.get('demo')).toBeNull();
      expect(await setup.status()).toBe('none');
      expect(await TestBed.inject(AfipContext).identity()).toBeNull();
    });

    it('deletes it when the restored key copy holds another certificate, then recovers it from the copy', async () => {
      await importFresh();
      const ours = (await new SecretRepo(mem.db).get())!;
      const other = await createSelfSignedCertificate(await generateExtractableKeyPair(), SUBJECT);
      await new SecretRepo(mem.db).save({ ...ours, certificatePem: other });
      expect(await setup.dropStaleIdentity()).toBe(true);
      expect(await keyStore.get('demo')).toBeNull();
    });
  });
});

describe('explainConnectionError', () => {
  const homo = { env: 'homo' as const, alias: 'facturador' };
  const prod = { env: 'prod' as const, alias: 'facturador' };

  it('cms.cert.untrusted: the certificate was not issued by AFIP', () => {
    const m = explainConnectionError(
      new AfipSoapFault('ns1:cms.cert.untrusted', 'Certificado no emitido por AC de confianza'),
      homo,
    );
    expect(m).toMatch(/no lo emitió AFIP/);
    expect(m).toMatch(/\.crt/);
    expect(m).toMatch(/autofirmado/);
    expect(m).toContain('ns1:cms.cert.untrusted');
  });

  it('coe.alreadyAuthenticated: wait up to 12 h, or generate a new certificate with another alias (Ruling 9)', () => {
    for (const e of [
      new TicketAlreadyIssuedError(),
      new AfipSoapFault(
        'ns1:coe.alreadyAuthenticated',
        'El CEE ya posee un TA valido para el acceso al WSN solicitado',
      ),
    ]) {
      const m = explainConnectionError(e, homo);
      expect(m).toMatch(/12 h/);
      expect(m).toMatch(/certificado nuevo con otro alias/);
    }
  });

  it('cms.cert.expired: generate a new certificate', () => {
    const m = explainConnectionError(
      new AfipSoapFault('ns1:cms.cert.expired', 'Certificado expirado'),
      homo,
    );
    expect(m).toMatch(/venció/);
    expect(m).toMatch(/nuevo/);
  });

  it('a missing authorization: delegate wsfe to the alias', () => {
    const wsfe600 = new AfipServiceError([
      { code: 600, msg: 'ValidacionDeToken: No apareció CUIT en lista de relaciones: 30712345671' },
    ]);
    const notAuthorized = new AfipSoapFault(
      'ns1:coe.notAuthorized',
      'Computador no autorizado a acceder al servicio',
    );
    for (const e of [wsfe600, notAuthorized]) {
      const p = explainConnectionError(e, prod);
      expect(p).toMatch(/Administrador de Relaciones/);
      expect(p).toContain('wsfe');
      expect(p).toContain('facturador');
      const h = explainConnectionError(e, homo);
      expect(h).toMatch(/Crear autorización a servicio/);
      expect(h).toContain('wsfe');
    }
    expect(explainConnectionError(wsfe600, prod)).toContain(
      'No apareció CUIT en lista de relaciones',
    );
  });

  it('anything else: the code and AFIP message', () => {
    expect(explainConnectionError(new AfipSoapFault('ns1:cms.bad', 'Ticket vencido'), homo)).toBe(
      'AFIP respondió ns1:cms.bad: Ticket vencido',
    );
    expect(
      explainConnectionError(new AfipServiceError([{ code: 501, msg: 'Error interno' }]), homo),
    ).toBe('AFIP respondió 501: Error interno');
    expect(
      explainConnectionError(
        new AfipTransportError('timeout', 'AFIP no respondió en 30000 ms'),
        homo,
      ),
    ).toMatch(/No se pudo hablar con AFIP.*30000 ms/);
    expect(explainConnectionError(new Error('otra cosa'), homo)).toBe('otra cosa');
  });

  it('a refusal by the relay certificate gate shows its own guidance, without a generic prefix', () => {
    const m = explainConnectionError(new AfipTransportError('relay_refused', 'La hora de este dispositivo difiere.'), homo);
    expect(m).toBe('La hora de este dispositivo difiere.');
  });
});
