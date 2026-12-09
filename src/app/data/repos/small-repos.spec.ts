// @vitest-environment node
import { EncryptedKey } from '../../crypto/keys';
import { MemoryDb, openMemoryDb } from '../memory-db.spec-util';
import { Company } from '../models';
import { CompanyRepo } from './company-repo';
import { SecretRepo } from './secret-repo';
import { SettingsRepo } from './settings-repo';

describe('CompanyRepo, SettingsRepo and SecretRepo', () => {
  let mem: MemoryDb;

  beforeAll(async () => {
    mem = await openMemoryDb();
  });
  afterAll(() => mem.close());
  beforeEach(() => mem.reset());

  it('CompanyRepo keeps a single company', async () => {
    const repo = new CompanyRepo(mem.db);
    expect(await repo.get()).toBeNull();
    const c: Company = {
      cuit: '20301112220', razonSocial: 'Mi Negocio', condicionIva: 'MONO', domicilio: 'Calle 1',
      inicioActividades: '2020-01-01', iibb: 'Exento', environment: 'homo', puntoVenta: 1,
    };
    await repo.save(c);
    await repo.save({ ...c, environment: 'prod', puntoVenta: 4 });
    expect(await repo.get()).toEqual({ ...c, environment: 'prod', puntoVenta: 4 });
  });

  it('SettingsRepo stores any JSON value, strings included', async () => {
    const repo = new SettingsRepo(mem.db);
    expect(await repo.get('lastBackupAt')).toBeNull();
    await repo.set('lastBackupAt', '2026-12-05T10:00:00.000Z');
    await repo.set('looksLikeJson', '{"a":1}');
    await repo.set('obj', { a: [1, 'x'], b: null });
    expect(await repo.get<string>('lastBackupAt')).toBe('2026-12-05T10:00:00.000Z');
    expect(await repo.get<string>('looksLikeJson')).toBe('{"a":1}');
    expect(await repo.get('obj')).toEqual({ a: [1, 'x'], b: null });
    await repo.set('obj', 2);
    expect(await repo.get('obj')).toBe(2);
  });

  it('SecretRepo keeps the encrypted key and the certificate', async () => {
    const repo = new SecretRepo(mem.db);
    expect(await repo.get()).toBeNull();
    const encrypted: EncryptedKey = { v: 1, kdf: 'PBKDF2-SHA256', iterations: 600000, salt: 'c2FsdA==', iv: 'aXY=', ciphertext: 'Y3Q=' };
    await repo.save({ encrypted, certificatePem: null });
    expect(await repo.get()).toEqual({ encrypted, certificatePem: null });
    await repo.save({ encrypted, certificatePem: '-----BEGIN CERTIFICATE-----\nMII\n-----END CERTIFICATE-----' });
    expect((await repo.get())!.certificatePem).toContain('BEGIN CERTIFICATE');
  });
});
