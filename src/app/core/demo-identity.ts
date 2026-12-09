import { createSelfSignedCertificate } from '../crypto/certificates';
import { KeyStore, StoredIdentity } from '../crypto/key-store';
import { EncryptedKey, encryptPkcs8, exportPkcs8, generateExtractableKeyPair, importSigningKey } from '../crypto/keys';
import { DEMO_COMPANY } from '../data/seed-demo';
import { SecretRepo } from '../data/repos/secret-repo';
import { PadronPersona } from '../domain/afip/padron-codec';

/** The demo identity is throwaway, so its passphrase is public. */
export const DEMO_PASSPHRASE = 'demo';
export const DEMO_WORKSPACE_KEY = 'demo';

/** The simulated padrón: the CUITs seeded as clients plus the demo company itself. */
export const DEMO_PADRON: Record<string, PadronPersona> = {
  '30700000016': {
    cuit: '30700000016',
    razonSocial: 'Ferretería Los Andes S.A.',
    domicilio: 'Av. 13 nº 850, La Plata, Buenos Aires',
    emitterCondition: 'RI',
    receiverCondId: 1,
  },
  '27123456780': {
    cuit: '27123456780',
    razonSocial: 'PÉREZ, JUANA',
    domicilio: 'Calle 45 nº 320, La Plata, Buenos Aires',
    emitterCondition: 'MONO',
    receiverCondId: 6,
  },
  [DEMO_COMPANY.cuit]: {
    cuit: DEMO_COMPANY.cuit,
    razonSocial: DEMO_COMPANY.razonSocial,
    domicilio: DEMO_COMPANY.domicilio,
    emitterCondition: 'RI',
    receiverCondId: 1,
  },
};

/**
 * Creates the demo signing identity once: a self-signed certificate for the demo company, the PKCS#8
 * encrypted with the passphrase `demo` (backed up in the database too), and a non-extractable key handle.
 */
export async function ensureDemoIdentity(keyStore: KeyStore, secrets: SecretRepo): Promise<StoredIdentity> {
  const existing = await keyStore.get(DEMO_WORKSPACE_KEY);
  if (existing?.certificatePem) return existing;

  const pair = await generateExtractableKeyPair();
  const certificatePem = await createSelfSignedCertificate(pair, {
    cuit: DEMO_COMPANY.cuit,
    razonSocial: DEMO_COMPANY.razonSocial,
    alias: 'facturador-demo',
  });
  const pkcs8 = await exportPkcs8(pair.privateKey);
  let encrypted: EncryptedKey;
  let privateKey: CryptoKey;
  try {
    encrypted = await encryptPkcs8(pkcs8, DEMO_PASSPHRASE);
    privateKey = await importSigningKey(pkcs8);
  } finally {
    pkcs8.fill(0);
  }
  const identity: StoredIdentity = {
    privateKey,
    publicKey: pair.publicKey,
    certificatePem,
    encrypted,
    createdAt: new Date().toISOString(),
  };
  await keyStore.put(DEMO_WORKSPACE_KEY, identity);
  await secrets.save({ encrypted, certificatePem });
  return identity;
}
