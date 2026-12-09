import { argon2id } from 'hash-wasm';
import * as pkijs from 'pkijs';
import { encryptPkcs8V1 } from './legacy-v1.spec-util';
import { derToPem, fromBase64, toBase64 } from './pem';
import {
  EncryptedKey,
  EncryptedPemKeyError,
  SIGNING_ALGORITHM,
  WrongPassphraseError,
  decryptPkcs8,
  encryptPkcs8,
  exportPkcs8,
  generateExtractableKeyPair,
  importSigningKey,
  pkcs8FromPem,
  publicKeyFromPkcs8,
} from './keys';

/** PEM with any label (the app's derToPem only knows the labels it writes). */
function pem(der: Uint8Array, label: string, headers = ''): string {
  const body = (toBase64(der).match(/.{1,64}/g) ?? []).join('\n');
  return `-----BEGIN ${label}-----\n${headers}${body}\n-----END ${label}-----\n`;
}

/** The PKCS#1 RSAPrivateKey inside a PKCS#8 PrivateKeyInfo (what `openssl genrsa` writes). */
function pkcs1Of(pkcs8: Uint8Array<ArrayBuffer>): Uint8Array {
  return new Uint8Array(pkijs.PrivateKeyInfo.fromBER(pkcs8).privateKey.valueBlock.valueHexView);
}

async function spki(k: CryptoKey): Promise<number[]> {
  return Array.from(new Uint8Array(await crypto.subtle.exportKey('spki', k)));
}

describe('keys', () => {
  let pkcs8: Uint8Array<ArrayBuffer>;

  beforeAll(async () => {
    const pair = await generateExtractableKeyPair();
    pkcs8 = await exportPkcs8(pair.privateKey);
  });

  it('generates an extractable RSA-2048 key pair with e=65537 for RSASSA-PKCS1-v1_5/SHA-256', async () => {
    const pair = await generateExtractableKeyPair();
    const alg = pair.privateKey.algorithm as RsaHashedKeyAlgorithm;
    expect(alg.name).toBe('RSASSA-PKCS1-v1_5');
    expect(alg.hash.name).toBe('SHA-256');
    expect(alg.modulusLength).toBe(2048);
    expect(Array.from(alg.publicExponent)).toEqual([1, 0, 1]);
    expect(pair.privateKey.extractable).toBe(true);
    expect(SIGNING_ALGORITHM).toEqual({ name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' });
  });

  it('imports a non-extractable signing key that cannot be exported', async () => {
    const k = await importSigningKey(pkcs8);
    expect(k.type).toBe('private');
    expect(k.extractable).toBe(false);
    expect(k.usages).toEqual(['sign']);
    await expect(crypto.subtle.exportKey('pkcs8', k)).rejects.toThrow();
    await expect(crypto.subtle.exportKey('jwk', k)).rejects.toThrow();
  });

  it('derives a verify-only public key from the PKCS#8 that checks signatures of the imported key', async () => {
    const priv = await importSigningKey(pkcs8);
    const pub = await publicKeyFromPkcs8(pkcs8);
    expect(pub.type).toBe('public');
    expect(pub.usages).toEqual(['verify']);
    const data = new TextEncoder().encode('hola');
    const sig = await crypto.subtle.sign(SIGNING_ALGORITHM, priv, data);
    expect(await crypto.subtle.verify(SIGNING_ALGORITHM, pub, sig, data)).toBe(true);
    const other = await publicKeyFromPkcs8(
      await exportPkcs8((await generateExtractableKeyPair()).privateKey),
    );
    expect(await crypto.subtle.verify(SIGNING_ALGORITHM, other, sig, data)).toBe(false);
  });

  it('encrypts the PKCS#8 as a v2 record (Argon2id) with exactly these fields, and decrypts it', async () => {
    const e = await encryptPkcs8(pkcs8, 'una frase bastante larga');
    expect(Object.keys(e)).toEqual(['v', 'kdf', 'm', 't', 'p', 'salt', 'iv', 'ciphertext']);
    expect(e).toMatchObject({ v: 2, kdf: 'Argon2id', m: 65536, t: 3, p: 4 });
    expect(fromBase64(e.salt).length).toBe(16);
    expect(fromBase64(e.iv).length).toBe(12);
    // AES-GCM: ciphertext = plaintext + 16-byte tag
    expect(fromBase64(e.ciphertext).length).toBe(pkcs8.length + 16);
    const back = await decryptPkcs8(e, 'una frase bastante larga');
    expect(Array.from(back)).toEqual(Array.from(pkcs8));
  });

  it('keys a v2 record with Argon2id(m = 65536, t = 3, p = 4) of the NFC passphrase and its salt', async () => {
    const e = await encryptPkcs8(pkcs8, 'frase con eñe 789');
    const raw = await argon2id({
      password: new TextEncoder().encode('frase con eñe 789'.normalize('NFC')),
      salt: fromBase64(e.salt),
      iterations: 3,
      parallelism: 4,
      memorySize: 65536,
      hashLength: 32,
      outputType: 'binary',
    });
    const key = await crypto.subtle.importKey('raw', new Uint8Array(raw), 'AES-GCM', false, [
      'decrypt',
    ]);
    const pt = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: fromBase64(e.iv) },
      key,
      fromBase64(e.ciphertext),
    );
    expect(Array.from(new Uint8Array(pt))).toEqual(Array.from(pkcs8));
  });

  it('still reads a v1 record (PBKDF2-SHA256, 600,000 iterations), with the same error for a wrong passphrase', async () => {
    const v1 = await encryptPkcs8V1(pkcs8, 'frase de antes 123');
    expect(Array.from(await decryptPkcs8(v1, 'frase de antes 123'))).toEqual(Array.from(pkcs8));
    await expect(decryptPkcs8(v1, 'frase de antes 124')).rejects.toBeInstanceOf(
      WrongPassphraseError,
    );
  });

  it('reads a literal v1 record written by the PBKDF2 code (68b275b)', async () => {
    // Captured once by running encryptPkcs8 from commit 68b275b (src/app/crypto/keys.ts, PBKDF2-SHA256, 600,000)
    // on the UTF-8 bytes of the text below with the passphrase below; it is not a real key.
    const V1_RECORD: EncryptedKey = {
      v: 1,
      kdf: 'PBKDF2-SHA256',
      iterations: 600000,
      salt: 'DeLEuSiZplwQLrVh0WJD6w==',
      iv: 'IuYYOPL2JpL3Fb14',
      ciphertext:
        '7R32Y6BoWtKb1OH5UiPVEQHu8Z7QiYo/XzwwqxSAC2dEjLZaKiBdH2CnCTyxVLym+TwKkEL40JBzhIsHzH0Zmi9nyB8ydDGBm1k=',
    };
    const plaintext = 'PKCS#8 de prueba para el formato v1 (no es una clave real)';
    const passphrase = 'frase de la versión 1, con eñe';
    const back = await decryptPkcs8(V1_RECORD, passphrase);
    expect(new TextDecoder().decode(back)).toBe(plaintext);
    // The same passphrase typed with a combining tilde and accent opens it too (NFC, as v1 always did).
    expect(
      new TextDecoder().decode(await decryptPkcs8(V1_RECORD, passphrase.normalize('NFD'))),
    ).toBe(plaintext);
    await expect(decryptPkcs8(V1_RECORD, 'frase de la version 1, con ene')).rejects.toBeInstanceOf(
      WrongPassphraseError,
    );
  });

  it('refuses tampered parameters before any derivation runs', async () => {
    const v2 = await encryptPkcs8(pkcs8, 'frase correcta 789');
    const v1 = await encryptPkcs8V1(pkcs8, 'frase correcta 789');
    const tampered = [
      { ...v2, m: 1024 },
      { ...v2, m: 4194304 }, // 4 GiB
      { ...v2, t: 1 },
      { ...v2, t: 3000 },
      { ...v2, p: 1 },
      { ...v2, kdf: 'Argon2i' },
      { ...v2, kdf: 'PBKDF2-SHA256' },
      { ...v2, v: 3 },
      { ...v2, v: 1 },
      { ...v2, salt: toBase64(new Uint8Array(8)) },
      { ...v1, iterations: 1 },
      { ...v1, v: 2 },
      { ...v1, kdf: 'Argon2id' },
    ] as unknown as EncryptedKey[];
    // Any derivation goes through one of these: the Argon2id worker, or WebCrypto for PBKDF2 and the AES key.
    const worker = vi.fn();
    vi.stubGlobal('Worker', worker);
    const importKey = vi.spyOn(crypto.subtle, 'importKey');
    const deriveKey = vi.spyOn(crypto.subtle, 'deriveKey');
    try {
      for (const e of tampered) {
        await expect(decryptPkcs8(e, 'frase correcta 789')).rejects.toThrow(
          'Formato de clave cifrada no soportado',
        );
      }
      expect(worker).not.toHaveBeenCalled();
      expect(importKey).not.toHaveBeenCalled();
      expect(deriveKey).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      importKey.mockRestore();
      deriveKey.mockRestore();
    }
  });

  it('uses a fresh salt and IV on every encryption', async () => {
    const a = await encryptPkcs8(pkcs8, 'otra frase cualquiera');
    const b = await encryptPkcs8(pkcs8, 'otra frase cualquiera');
    expect(a.salt).not.toBe(b.salt);
    expect(a.iv).not.toBe(b.iv);
    expect(a.ciphertext).not.toBe(b.ciphertext);
  });

  it('throws WrongPassphraseError for a wrong passphrase or tampered ciphertext', async () => {
    const e = await encryptPkcs8(pkcs8, 'frase correcta 123');
    await expect(decryptPkcs8(e, 'frase incorrecta 123')).rejects.toBeInstanceOf(
      WrongPassphraseError,
    );
    await expect(decryptPkcs8(e, 'frase incorrecta 123')).rejects.toThrow(
      'La frase de acceso no es correcta',
    );
    const ct = fromBase64(e.ciphertext);
    ct[10] ^= 0x01;
    const tampered = { ...e, ciphertext: btoa(String.fromCharCode(...ct)) };
    await expect(decryptPkcs8(tampered, 'frase correcta 123')).rejects.toBeInstanceOf(
      WrongPassphraseError,
    );
  });

  it('derives the public key from the PKCS#8 structure without exporting the private key', async () => {
    const pair = await generateExtractableKeyPair();
    const der = await exportPkcs8(pair.privateKey);
    const exportKey = vi.spyOn(crypto.subtle, 'exportKey');
    let pub: CryptoKey;
    try {
      pub = await publicKeyFromPkcs8(der);
      expect(exportKey).not.toHaveBeenCalled();
    } finally {
      exportKey.mockRestore();
    }
    expect(await spki(pub)).toEqual(await spki(pair.publicKey));
  });

  it('rejects a PKCS#8 that is not an RSA key', async () => {
    const ec = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'sign',
    ]);
    const der = new Uint8Array(await crypto.subtle.exportKey('pkcs8', ec.privateKey));
    await expect(publicKeyFromPkcs8(der)).rejects.toThrow(/RSA/);
  });

  it('maps only an OperationError to WrongPassphraseError and rethrows anything else', async () => {
    const e = await encryptPkcs8(pkcs8, 'frase correcta 456');
    const decrypt = vi
      .spyOn(crypto.subtle, 'decrypt')
      .mockRejectedValueOnce(new TypeError('motor roto'));
    try {
      const err = await decryptPkcs8(e, 'frase correcta 456').catch((x: unknown) => x);
      expect(err).toBeInstanceOf(TypeError);
      expect(err).not.toBeInstanceOf(WrongPassphraseError);
    } finally {
      decrypt.mockRestore();
    }
  });

  describe('pkcs8FromPem', () => {
    it('returns the bytes of a PKCS#8 PEM (BEGIN PRIVATE KEY)', () => {
      expect(Array.from(pkcs8FromPem(derToPem(pkcs8, 'PRIVATE KEY')))).toEqual(Array.from(pkcs8));
    });

    it('wraps a PKCS#1 key (BEGIN RSA PRIVATE KEY) into PKCS#8 with rsaEncryption and NULL params', async () => {
      const pkcs1 = pkcs1Of(pkcs8);
      const wrapped = pkcs8FromPem(pem(pkcs1, 'RSA PRIVATE KEY'));
      const info = pkijs.PrivateKeyInfo.fromBER(wrapped);
      expect(info.version).toBe(0);
      expect(info.privateKeyAlgorithm.algorithmId).toBe('1.2.840.113549.1.1.1');
      expect(info.privateKeyAlgorithm.algorithmParams?.constructor.name).toBe('Null');
      expect(Array.from(info.privateKey.valueBlock.valueHexView)).toEqual(Array.from(pkcs1));
      // It imports, and signs like the original key.
      const priv = await importSigningKey(wrapped);
      const data = new TextEncoder().encode('pkcs1');
      const sig = await crypto.subtle.sign(SIGNING_ALGORITHM, priv, data);
      expect(
        await crypto.subtle.verify(SIGNING_ALGORITHM, await publicKeyFromPkcs8(pkcs8), sig, data),
      ).toBe(true);
    });

    it('refuses encrypted PEM keys with a message asking for an unencrypted one', () => {
      const encrypted = pem(new Uint8Array([1, 2, 3]), 'ENCRYPTED PRIVATE KEY');
      const legacy = pem(
        pkcs1Of(pkcs8),
        'RSA PRIVATE KEY',
        'Proc-Type: 4,ENCRYPTED\nDEK-Info: AES-256-CBC,00112233445566778899AABBCCDDEEFF\n\n',
      );
      for (const k of [encrypted, legacy]) {
        expect(() => pkcs8FromPem(k)).toThrow(EncryptedPemKeyError);
        expect(() => pkcs8FromPem(k)).toThrow(/sin cifrar/);
      }
    });

    it('refuses something that is not a private key', () => {
      expect(() => pkcs8FromPem(derToPem(new Uint8Array([1, 2, 3]), 'CERTIFICATE'))).toThrow(
        /clave privada/,
      );
      expect(() => pkcs8FromPem('hola')).toThrow(/clave privada/);
    });
  });
});
