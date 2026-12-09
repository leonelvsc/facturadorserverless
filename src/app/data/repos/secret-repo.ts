import type { EncryptedKey } from '../../crypto/keys';
import { jsonParam } from '../convert';
import type { DatabaseLike } from '../database';

export interface StoredSecret {
  /** The passphrase-encrypted PKCS#8; the plain key is never stored. */
  encrypted: EncryptedKey;
  certificatePem: string | null;
}

/** The backup copy of the signing key (table backup_secret). Never log what it returns. */
export class SecretRepo {
  constructor(private readonly db: DatabaseLike) {}

  async get(): Promise<StoredSecret | null> {
    const [r] = await this.db.query<{ encrypted_key: EncryptedKey; certificate_pem: string | null }>(
      'select encrypted_key, certificate_pem from backup_secret where id = 1',
    );
    return r ? { encrypted: r.encrypted_key, certificatePem: r.certificate_pem } : null;
  }

  async save(s: StoredSecret): Promise<void> {
    await this.db.save((tx) =>
      tx.query(
        `insert into backup_secret (id, encrypted_key, certificate_pem) values (1, $1::text::jsonb, $2)
         on conflict (id) do update set
           encrypted_key = excluded.encrypted_key, certificate_pem = excluded.certificate_pem, updated_at = now()`,
        [jsonParam(s.encrypted), s.certificatePem],
      ),
    );
  }
}
