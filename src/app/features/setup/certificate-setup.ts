import { Service, inject } from '@angular/core';
import { tr } from '../../core/i18n/tr';
import { AfipTransportError } from '../../afip/transport';
import { AfipContext } from '../../core/afip-context';
import { KEY_STORE } from '../../core/key-store-token';
import { WorkspaceService } from '../../core/workspace';
import {
  CertificateInfo,
  certificateMatchesKey,
  parseCertificate,
} from '../../crypto/certificates';
import { createCsr } from '../../crypto/csr';
import { StoredIdentity } from '../../crypto/key-store';
import {
  EncryptedKey,
  decryptPkcs8,
  encryptPkcs8,
  exportPkcs8,
  generateExtractableKeyPair,
  importSigningKey,
  isLegacyKey,
  pkcs8FromPem,
  publicKeyFromPkcs8,
} from '../../crypto/keys';
import { derToPem, fromBase64, pemBlock } from '../../crypto/pem';
import { Database } from '../../data/database';
import type { Company } from '../../data/models';
import { CompanyRepo } from '../../data/repos/company-repo';
import { SecretRepo, StoredSecret } from '../../data/repos/secret-repo';
import { SettingsRepo } from '../../data/repos/settings-repo';
import { formatCuit } from '../../domain/cuit';
import { errorSummary } from '../../sync/error-summary';
import { ConnectionContext, explainConnectionError } from './connection-messages';

export const PASSPHRASE_MIN_CHARS = 10;
/** Setting holding the CSR still waiting for its certificate, so it can be downloaded again later. */
const PENDING_CSR_SETTING = 'certificate.pending_csr';
/** KeyStore key suffix of the generated key that waits for its certificate (`<workspace>:pending`). */
const PENDING_SUFFIX = ':pending';

export type SetupStatus = 'none' | 'awaiting_certificate' | 'ready';

export interface ConnectionReport {
  dummy: 'ok' | 'error';
  login: 'ok' | 'error';
  puntosDeVenta: { nro: number; bloqueado: boolean }[];
  message: string | null;
}

export interface PendingCsr {
  alias: string;
  pem: string;
}

export class CertificateMismatchError extends Error {
  constructor(
    message = tr('El certificado no corresponde a la clave guardada en este navegador. Subí el .crt que AFIP generó con el CSR que descargaste acá.'),
  ) {
    super(message);
    this.name = 'CertificateMismatchError';
  }
}

export class CuitMismatchError extends Error {
  constructor(
    readonly certificateCuit: string | null,
    readonly companyCuit: string,
  ) {
    super(
      certificateCuit
        ? tr('El certificado es del CUIT {0}, pero la empresa tiene el CUIT {1}.', formatCuit(certificateCuit), formatCuit(companyCuit))
        : tr('El certificado no indica un CUIT (serialNumber «CUIT …»), y la empresa tiene el CUIT {0}.', formatCuit(companyCuit)),
    );
    this.name = 'CuitMismatchError';
  }
}

function checkPassphrase(passphrase: string): void {
  if ([...passphrase].length < PASSPHRASE_MIN_CHARS) {
    throw new Error(
      tr('La frase de acceso tiene que tener al menos {0} caracteres.', PASSPHRASE_MIN_CHARS),
    );
  }
}

function checkCuit(info: CertificateInfo, company: Company): void {
  if (info.subject.cuit !== company.cuit)
    throw new CuitMismatchError(info.subject.cuit, company.cuit);
}

/** The first CERTIFICATE block, re-encoded as a clean PEM, and what it says. */
async function readCertificate(text: string): Promise<{ pem: string; info: CertificateInfo }> {
  const block = pemBlock(text);
  if (block?.label !== 'CERTIFICATE') {
    throw new Error(
      tr('El archivo no es un certificado en formato PEM (BEGIN CERTIFICATE). Subí el .crt que te dio AFIP.'),
    );
  }
  try {
    const pem = derToPem(fromBase64(block.body), 'CERTIFICATE');
    return { pem, info: await parseCertificate(pem) };
  } catch {
    throw new Error(
      tr('No se pudo leer el certificado: el archivo está dañado o no es un certificado X.509.'),
    );
  }
}

/**
 * Sets up the signing identity of the active workspace (spec §5.4): generate a key and CSR or import a
 * key and certificate, attach AFIP's certificate, test the connection, and restore from the backup copy.
 * The signing key is always stored non-extractable; only the passphrase-encrypted PKCS#8 is persisted,
 * and plaintext PKCS#8 bytes are zeroed as soon as they have been used.
 *
 * A generated key waits in a pending slot (KeyStore `<workspace>:pending`, plus its CSR in settings) and
 * never touches the active identity: the working certificate and its backup copy stay in use until the
 * new certificate is attached, which promotes the pending key. Importing replaces the active identity
 * directly (it is validated before any write).
 */
@Service()
export class CertificateSetup {
  private readonly workspace = inject(WorkspaceService);
  private readonly afip = inject(AfipContext);
  private readonly db = inject(Database);
  private readonly keyStore = inject(KEY_STORE);

  /** 'ready' while an active certificate exists, even if a new key is pending (see pendingCsr). */
  async status(): Promise<SetupStatus> {
    const active = await this.keyStore.get(this.workspaceKey());
    if (active?.certificatePem) return 'ready';
    if (active || (await this.keyStore.get(this.pendingKey()))) return 'awaiting_certificate';
    return 'none';
  }

  /** The attached certificate, if any. */
  async certificate(): Promise<CertificateInfo | null> {
    const pem = (await this.keyStore.get(this.workspaceKey()))?.certificatePem;
    return pem ? parseCertificate(pem) : null;
  }

  /** The CSR of the pending key (generated here, still waiting for AFIP's certificate), or null. */
  async pendingCsr(): Promise<PendingCsr | null> {
    if (!(await this.keyStore.get(this.pendingKey()))) return null;
    return new SettingsRepo(this.db).get<PendingCsr>(PENDING_CSR_SETTING);
  }

  /** Drops the pending key and its CSR; the active identity is not touched. */
  async discardPending(): Promise<void> {
    await this.keyStore.delete(this.pendingKey());
    await this.setPendingCsr(null);
  }

  /**
   * Generates a key pair, keeps it as the pending identity (non-extractable, with its encrypted PKCS#8)
   * and returns the CSR PEM. The active identity, if any, stays in use.
   */
  async generateKeyAndCsr(alias: string, passphrase: string): Promise<string> {
    checkPassphrase(passphrase);
    const company = this.requireCompany();
    const subject = { cuit: company.cuit, razonSocial: company.razonSocial, alias: alias.trim() };
    const pair = await generateExtractableKeyPair();
    // Signed before anything is stored: an invalid subject (O or CN too long) leaves no trace.
    const csr = await createCsr(pair, subject);
    const pkcs8 = await exportPkcs8(pair.privateKey);
    let encrypted: EncryptedKey;
    let privateKey: CryptoKey;
    try {
      encrypted = await encryptPkcs8(pkcs8, passphrase);
      privateKey = await importSigningKey(pkcs8);
    } finally {
      pkcs8.fill(0);
    }
    await this.keyStore.put(this.pendingKey(), {
      privateKey,
      publicKey: pair.publicKey,
      certificatePem: null,
      encrypted,
      createdAt: new Date().toISOString(),
    });
    await this.setPendingCsr({ alias: subject.alias, pem: csr });
    return csr;
  }

  /**
   * Attaches AFIP's certificate: the key must match (the pending key, which is then promoted to active,
   * or the active key, for a renewed certificate), then the CUIT.
   */
  async attachCertificate(crtPem: string): Promise<CertificateInfo> {
    const company = this.requireCompany();
    const [active, pending] = await Promise.all([
      this.keyStore.get(this.workspaceKey()),
      this.keyStore.get(this.pendingKey()),
    ]);
    if (!active && !pending) throw new Error(tr('Primero generá la clave y el CSR en este navegador.'));
    const { pem, info } = await readCertificate(crtPem);
    const holder =
      pending && (await certificateMatchesKey(pem, pending.publicKey))
        ? pending
        : active && (await certificateMatchesKey(pem, active.publicKey))
          ? active
          : null;
    if (!holder) throw new CertificateMismatchError();
    checkCuit(info, company);
    await this.activate({ ...holder, certificatePem: pem });
    if (holder === pending) await this.discardPending();
    return info;
  }

  /**
   * Imports an existing unencrypted PEM key (PKCS#8 or PKCS#1) with its certificate. Everything is
   * validated before any write; then it replaces the active identity and drops a pending key.
   */
  async importKeyAndCertificate(
    keyPem: string,
    crtPem: string,
    passphrase: string,
  ): Promise<CertificateInfo> {
    checkPassphrase(passphrase);
    const company = this.requireCompany();
    const { pem, info } = await readCertificate(crtPem);
    const pkcs8 = pkcs8FromPem(keyPem);
    try {
      const publicKey = await publicKeyFromPkcs8(pkcs8);
      if (!(await certificateMatchesKey(pem, publicKey))) {
        throw new CertificateMismatchError(
          tr('El certificado no corresponde a la clave privada que subiste.'),
        );
      }
      checkCuit(info, company);
      let privateKey: CryptoKey;
      try {
        privateKey = await importSigningKey(pkcs8);
      } catch {
        throw new Error(tr('La clave privada no es una clave RSA válida.'));
      }
      const encrypted = await encryptPkcs8(pkcs8, passphrase);
      await this.activate({
        privateKey,
        publicKey,
        certificatePem: pem,
        encrypted,
        createdAt: new Date().toISOString(),
      });
      await this.discardPending();
      return info;
    } finally {
      pkcs8.fill(0);
    }
  }

  /**
   * FEDummy, a WSAA login for wsfe and FEParamGetPtosVenta. Each step is reported; failures carry Spanish
   * guidance (Ruling 6). A cached access ticket counts as a successful login.
   */
  async testConnection(): Promise<ConnectionReport> {
    const report: ConnectionReport = {
      dummy: 'error',
      login: 'error',
      puntosDeVenta: [],
      message: null,
    };
    const messages: string[] = [];
    const ctx: ConnectionContext = { env: this.afip.env(), alias: null };
    const note = (m: string) => {
      if (!messages.includes(m)) messages.push(m);
    };

    try {
      const d = await this.afip.wsfe().dummy();
      const down = Object.entries({
        AppServer: d.appServer,
        DbServer: d.dbServer,
        AuthServer: d.authServer,
      }).filter(([, v]) => v.toUpperCase() !== 'OK');
      if (down.length) {
        note(
          tr('AFIP informa problemas en sus servidores ({0}).', down.map(([k, v]) => `${k}: ${v || tr('sin dato')}`).join(', ')),
        );
      } else {
        report.dummy = 'ok';
      }
    } catch (e) {
      // Without a certificate the relay cannot be reached at all; the certificate note below says what to do.
      const noCertificate = e instanceof AfipTransportError && e.kind === 'relay_refused' && !(await this.afip.identity());
      if (!noCertificate) note(explainConnectionError(e, ctx));
    }

    const identity = await this.afip.identity();
    if (!identity) {
      note(
        tr('Todavía no hay un certificado adjunto: completá el asistente para iniciar sesión en AFIP.'),
      );
    } else {
      ctx.alias =
        (await parseCertificate(identity.certificatePem).catch(() => null))?.subject.cn ?? null;
      try {
        const ticket = await this.afip.wsaa().getTicket(ctx.env, identity, 'wsfe');
        report.login = 'ok';
        const pvs = await this.afip
          .wsfe()
          .puntosDeVenta({ token: ticket.token, sign: ticket.sign, cuit: identity.cuit });
        // A point of sale that was closed (FchBaja) cannot be used either.
        report.puntosDeVenta = pvs.map((p) => ({
          nro: p.nro,
          bloqueado: p.bloqueado || p.fchBaja !== null,
        }));
      } catch (e) {
        note(explainConnectionError(e, ctx));
      }
    }

    report.message = messages.length ? messages.join(' ') : null;
    return report;
  }

  /** True when this workspace's data holds the passphrase-encrypted key copy (table backup_secret). */
  async hasBackupCopy(): Promise<boolean> {
    return (await new SecretRepo(this.db).get()) !== null;
  }

  /**
   * M4, after a restore: the active identity must belong to the restored data. It is deleted when its certificate's
   * CUIT is not the restored company's, or when the restored key copy holds another certificate, so AfipContext
   * never pairs the old key with the new company. Returns true when it was deleted.
   */
  async dropStaleIdentity(): Promise<boolean> {
    const key = this.workspaceKey();
    const active = await this.keyStore.get(key);
    if (!active) return false;
    const [company, secret] = await Promise.all([new CompanyRepo(this.db).get(), new SecretRepo(this.db).get()]);
    const certificateCuit = active.certificatePem
      ? ((await parseCertificate(active.certificatePem).catch(() => null))?.subject.cuit ?? null)
      : null;
    const otherCertificate = secret !== null && secret.certificatePem?.trim() !== active.certificatePem?.trim();
    const stale = company === null || certificateCuit !== company.cuit || otherCertificate;
    if (stale) await this.keyStore.delete(key);
    return stale;
  }

  /**
   * Decrypts the backup copy (table backup_secret) and re-imports it as the non-extractable signing key. A v1 (PBKDF2)
   * copy is upgraded here, once and silently (upgradeLegacyCopy). A wrong passphrase throws before anything is written.
   */
  async restoreFromBackup(passphrase: string): Promise<void> {
    // The workspace whose copy is opened: the identity and any upgrade are written for this one only.
    const workspace = this.workspaceKey();
    const secrets = new SecretRepo(this.db);
    const secret = await secrets.get();
    if (!secret)
      throw new Error(tr('No hay una copia de la clave para restaurar en este espacio de trabajo.'));
    const pkcs8 = await decryptPkcs8(secret.encrypted, passphrase);
    try {
      const privateKey = await importSigningKey(pkcs8);
      const publicKey = await publicKeyFromPkcs8(pkcs8);
      const encrypted = isLegacyKey(secret.encrypted)
        ? await this.upgradeLegacyCopy(workspace, secrets, secret, pkcs8, passphrase)
        : secret.encrypted;
      await this.keyStore.put(workspace, {
        privateKey,
        publicKey,
        certificatePem: secret.certificatePem,
        encrypted,
        createdAt: new Date().toISOString(),
      });
    } finally {
      pkcs8.fill(0);
    }
  }

  /**
   * The passphrase that just opened a v1 copy encrypts it again as v2 (Argon2id), which replaces it in backup_secret;
   * returns the record the identity keeps. Best effort: if anything fails, the v1 copy stays (the next unlock tries
   * again), only the error's name is logged, and the restore goes on. Nothing is written once another workspace has
   * been chosen during the derivation, since `this.db` then holds that workspace's data.
   */
  private async upgradeLegacyCopy(
    workspace: string,
    secrets: SecretRepo,
    secret: StoredSecret,
    pkcs8: Uint8Array,
    passphrase: string,
  ): Promise<EncryptedKey> {
    try {
      const upgraded = await encryptPkcs8(pkcs8, passphrase);
      // No await between this check and the save: the save is sent to the database that is open right now.
      if (this.workspace.current() !== workspace) return secret.encrypted;
      await secrets.save({ encrypted: upgraded, certificatePem: secret.certificatePem });
      return upgraded;
    } catch (e) {
      console.warn('[certificado] la copia de la clave quedó en v1:', errorSummary(e));
      return secret.encrypted;
    }
  }

  private workspaceKey(): string {
    const current = this.workspace.current();
    if (!current) throw new Error(tr('No hay un espacio de trabajo elegido.'));
    return current;
  }

  private pendingKey(): string {
    return this.workspaceKey() + PENDING_SUFFIX;
  }

  private requireCompany(): Company {
    const company = this.workspace.company();
    if (!company) throw new Error(tr('Completá y guardá primero los datos de la empresa.'));
    return company;
  }

  /** Makes this the active identity (IndexedDB) and its backup copy (backup_secret, encrypted key only). */
  private async activate(identity: StoredIdentity): Promise<void> {
    await this.keyStore.put(this.workspaceKey(), identity);
    await new SecretRepo(this.db).save({
      encrypted: identity.encrypted,
      certificatePem: identity.certificatePem,
    });
  }

  private setPendingCsr(v: PendingCsr | null): Promise<void> {
    return new SettingsRepo(this.db).set(PENDING_CSR_SETTING, v);
  }
}
