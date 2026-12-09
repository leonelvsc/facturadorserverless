import { tr } from '../core/i18n/tr';
export type PemLabel = 'CERTIFICATE' | 'CERTIFICATE REQUEST' | 'PRIVATE KEY';

const PEM_BLOCK = /-----BEGIN ([A-Z0-9 ]+)-----([\s\S]*?)-----END \1-----/;

/** Label and raw body (base64 plus any RFC 1421 headers) of the first PEM block, or null. */
export function pemBlock(pem: string): { label: string; body: string } | null {
  const m = PEM_BLOCK.exec(pem);
  return m ? { label: m[1], body: m[2] } : null;
}

/** DER bytes of the first PEM block in the text, whatever its label. */
export function pemToDer(pem: string): Uint8Array<ArrayBuffer> {
  const block = pemBlock(pem);
  if (!block) throw new Error(tr('No es un archivo PEM válido'));
  return fromBase64(block.body);
}

export function derToPem(der: Uint8Array, label: PemLabel): string {
  const lines = toBase64(der).match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

export function toBase64(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) {
    s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  }
  return btoa(s);
}

/** Decodes standard base64, ignoring whitespace. */
export function fromBase64(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s.replace(/\s+/g, ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function toHex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

/** The same view when it is backed by an ArrayBuffer (what WebCrypto accepts), else a copy. */
export function bufferSource(b: Uint8Array): Uint8Array<ArrayBuffer> {
  return b.buffer instanceof ArrayBuffer ? (b as Uint8Array<ArrayBuffer>) : new Uint8Array(b);
}
