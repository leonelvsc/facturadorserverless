import 'fake-indexeddb/auto';
import { KeyStore } from '../crypto/key-store';
import { decryptPkcs8 } from '../crypto/keys';
import { parseCertificate } from '../crypto/certificates';
import { openMemoryDb, MemoryDb } from '../data/memory-db.spec-util';
import { SecretRepo } from '../data/repos/secret-repo';
import { DEMO_COMPANY } from '../data/seed-demo';
import { DEMO_PADRON, ensureDemoIdentity } from './demo-identity';

describe('ensureDemoIdentity', () => {
  let mem: MemoryDb;
  beforeAll(async () => {
    mem = await openMemoryDb();
  });
  afterAll(() => mem.close());

  it('creates a non-extractable, passphrase-protected demo identity once', async () => {
    const keyStore = new KeyStore('facturador-keys-demo-identity');
    const secrets = new SecretRepo(mem.db);
    const first = await ensureDemoIdentity(keyStore, secrets);
    const second = await ensureDemoIdentity(keyStore, secrets);
    expect(second.certificatePem).toBe(first.certificatePem);
    expect(first.privateKey.extractable).toBe(false);
    expect((await keyStore.get('demo'))?.certificatePem).toBe(first.certificatePem);

    const info = await parseCertificate(first.certificatePem!);
    expect(info.subject.cuit).toBe(DEMO_COMPANY.cuit);

    const backup = await secrets.get();
    expect(backup?.certificatePem).toBe(first.certificatePem);
    // the backup is a v2 (Argon2id) record and opens with the literal passphrase "demo"
    expect(backup?.encrypted).toMatchObject({ v: 2, kdf: 'Argon2id', m: 65536, t: 3, p: 4 });
    await expect(decryptPkcs8(backup!.encrypted, 'demo')).resolves.toBeInstanceOf(Uint8Array);
  });

  it('knows the three seeded CUITs in the simulated padrón', () => {
    expect(Object.keys(DEMO_PADRON).sort()).toEqual(['27123456780', '30700000016', '30712345671']);
    expect(DEMO_PADRON['27123456780'].receiverCondId).toBe(6);
    expect(DEMO_PADRON['30700000016'].receiverCondId).toBe(1);
  });
});
