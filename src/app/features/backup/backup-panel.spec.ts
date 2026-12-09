import { RESTORE_ACCESS_NOTE, restoredMessage } from './backup-panel';

describe('restoredMessage (Ruling 9, M4)', () => {
  it('points to the key recovery and to a new certificate when AFIP refuses a new access', () => {
    const m = restoredMessage({ keyInBackup: true, identityKept: false });
    expect(m).toMatch(/Recuperá la clave de firma en la sección Certificado/);
    expect(m).toContain(RESTORE_ACCESS_NOTE);
    expect(RESTORE_ACCESS_NOTE).toMatch(/hasta 12 h.*certificado nuevo con otro alias/);
  });

  it('says when the device key stays in use, and when the backup has no key', () => {
    expect(restoredMessage({ keyInBackup: true, identityKept: true })).toMatch(/sigue en uso/);
    expect(restoredMessage({ keyInBackup: false, identityKept: false })).toMatch(/no trae la clave/);
  });
});
