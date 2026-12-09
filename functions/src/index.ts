import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { onRequest } from 'firebase-functions/v2/https';
import { createMailbox, firestoreStore, type Mailbox } from './mailbox';
import { createRelay } from './relay';
import { AFIP_TRUST_ANCHORS, verifyRelaySignature } from './signature';
import { firestoreSignalStore } from './signals';

const relay = createRelay({
  fetchFn: fetch,
  now: () => Date.now(),
  // Only target, status, duration, size and a refusal reason. Never bodies, tokens, signs or certificates.
  log: (entry) => console.log(JSON.stringify(entry)),
  // Only requests signed with a certificate AFIP's CA issued for the target's environment are forwarded.
  verify: (input) => verifyRelaySignature(input, AFIP_TRUST_ANCHORS),
});

export const afipRelay = onRequest(
  { region: 'southamerica-east1', maxInstances: 2, concurrency: 20, timeoutSeconds: 30, memory: '256MiB' },
  async (req, res) => {
    const headers: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(req.headers)) headers[k] = Array.isArray(v) ? v[0] : v;
    const idx = req.path.indexOf('/api/afip/');
    const out = await relay({
      method: req.method,
      path: idx >= 0 ? req.path.slice(idx) : req.path,
      headers,
      body: req.rawBody ? req.rawBody.toString('utf8') : '',
    });
    res.status(out.status).set(out.headers).send(out.body);
  },
);

// The mailbox for multi-register sync: bundles, live-sync signals and pairing rooms. Same certificate gate as the relay,
// plus the certificate's CUIT must be the mailbox's (all but the pairing room's joiner route). Firestore is opened
// lazily, once, so the relay's cold start does not pay for it.
let mailbox: Mailbox | undefined;
function getMailbox(): Mailbox {
  if (mailbox === undefined) {
    const db = getFirestore(initializeApp(), 'facturador');
    mailbox = createMailbox({
      store: firestoreStore(db),
      signals: firestoreSignalStore(db),
      now: () => Date.now(),
      // Only env, route, status, duration, count and a reason code. Never bodies, room ids, signals or certificates.
      log: (entry) => console.log(JSON.stringify(entry)),
      verify: (input) => verifyRelaySignature(input, AFIP_TRUST_ANCHORS),
    });
  }
  return mailbox;
}

export const syncMailbox = onRequest(
  { region: 'southamerica-east1', maxInstances: 2, concurrency: 20, timeoutSeconds: 30, memory: '256MiB' },
  async (req, res) => {
    const headers: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(req.headers)) headers[k] = Array.isArray(v) ? v[0] : v;
    // originalUrl keeps the query string, which the client signed as part of the path.
    const idx = req.originalUrl.indexOf('/api/sync/');
    const out = await getMailbox()({
      method: req.method,
      path: idx >= 0 ? req.originalUrl.slice(idx) : req.originalUrl,
      headers,
      body: req.rawBody ? req.rawBody.toString('utf8') : '',
    });
    res.status(out.status).set(out.headers).send(out.body);
  },
);

// The functions that only one deployment has (local.ts, not in the repository), when there are any.
const local = join(__dirname, 'local.js');
if (existsSync(local)) Object.assign(exports, require(local));
