// Writes functions/src/afip-ca.ts, the certificate authorities the relay trusts, from the files AFIP publishes. The
// repository has only their SHA-256 fingerprints: a certificate that matches none of them is refused.
//
// Download the two certification chains from https://www.afip.gob.ar/ws/documentacion/certificados.asp, unzip them, and:
//   node functions/tools/pin-afip-ca.mjs <the certificate files, PEM or DER>
//
// When AFIP rotates an intermediate, its new fingerprint goes here and in afip-ca.test.ts.
import { X509Certificate } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const PINNED = {
  AFIP_HOMO_ROOT: ['FD:72:00:97:84:9F:D2:CA:0F:17:3F:1A:94:38:C3:61:71:35:61:C9:16:19:2A:38:FD:9A:E4:49:DD:1B:2D:34', 'AC Raiz Test: the testing root'],
  AFIP_HOMO_INTERMEDIATE: ['40:FD:CA:A7:BA:F7:66:D3:A6:44:E6:07:59:D4:EA:48:DD:9E:AB:E2:D5:42:EF:EB:5E:F0:73:B6:89:57:76:9E', 'Computadores Test: issues the testing web-service certificates'],
  AFIP_PROD_ROOT: ['81:40:C0:02:63:70:0B:5A:FC:CB:F4:62:28:CF:84:6F:EC:6F:1E:50:53:35:77:F4:D4:77:03:EA:C2:23:5B:95', 'AFIP Root CA 2: the production root'],
  AFIP_PROD_INTERMEDIATE: ['92:84:C8:A4:8B:A1:79:1F:AC:74:4A:95:B5:F7:E9:8C:0F:6A:DF:6E:78:6A:CB:84:69:91:11:35:F7:35:A5:1D', 'Computadores: issues the production web-service certificates'],
};

const PEM = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;
const given = process.argv.slice(2).flatMap((file) => {
  const bytes = readFileSync(file);
  return (bytes.toString('latin1').match(PEM) ?? [bytes]).map((c) => new X509Certificate(c));
});

const missing = [];
let out = '// Made by functions/tools/pin-afip-ca.mjs from the chains AFIP publishes. Not in the repository.\n';
for (const [name, [fingerprint, what]] of Object.entries(PINNED)) {
  const found = given.find((c) => c.fingerprint256 === fingerprint);
  if (found) out += `\n/** ${what}. Valid to ${found.validTo}. */\nexport const ${name} = \`${found.toString().trim()}\n\`;\n`;
  else missing.push(`${name} (${what}), SHA-256 ${fingerprint}`);
}
if (missing.length) {
  console.error(`Not among the files given:\n  ${missing.join('\n  ')}`);
  process.exit(1);
}
writeFileSync(new URL('../src/afip-ca.ts', import.meta.url), out);
console.log('functions/src/afip-ca.ts written: 4 certificates, fingerprints checked.');
