# Facturador

A point of sale that issues Argentine electronic invoices from the browser, with no server of its own, and keeps several
registers in sync directly between them over WebRTC.

**[Try the demo](https://facturador.franchelli.dev)** (sample data and a simulated tax agency, nothing to set up) ·
**[Read the paper](docs/paper/local-first-pos-sync-en.pdf)** (how the sync works, what it costs, and how it scales)

![The sale screen: product list, quick keys and the invoice being built](docs/images/sale.png)

## What it shows

- **Postgres in the browser.** The database is [PGlite](https://pglite.dev) (Postgres compiled to WebAssembly) on
  IndexedDB, shared by every tab. The app works offline.
- **Sync without a server that can read the data.** Registers that are online together exchange their changes over
  WebRTC data channels in about a second. For the rest there is a mailbox that stores only ciphertext.
- **Every change is signed.** A register's id is a hash of its Ed25519 public key, so no register can write in another's
  name, not even when it relays the other's changes.
- **The tax agency's certificate stays on the device.** Keys, certificate requests and CMS signatures are made with Web
  Crypto and PKI.js. The private key is never exportable.
- **English and Spanish**, WCAG 2.2 AA, and light and dark themes: the system's, or the one chosen with the sun/moon
  button.

It is a proof of concept. AFIP (now ARCA) is Argentina's tax agency; every invoice needs its authorization code, the CAE.
A CUIT is a tax ID.

There are two workspaces:

- **Demo:** a sample catalog, a throwaway key and certificate, and a simulated AFIP that runs in the browser. Invoices
  carry a "not valid" watermark. The debug drawer shows every exchange, including the decoded CMS.
- **Real:** your own CUIT and certificate, against AFIP's testing (*homologación*) or production servers, through a small
  relay, because AFIP sends no CORS headers. The relay forwards only requests signed with a certificate that AFIP issued
  for that environment (see [The relay's certificate gate](#the-relays-certificate-gate)).

## Architecture

```
Browser (Angular 22, zoneless, signals)
 ├─ UI (sale screen, setup, history, debug drawer, install guide), in English and Spanish
 ├─ Domain (pure TS): money, invoice rules, QR, CUIT, SOAP codec, login ticket request
 ├─ Crypto: Web Crypto + PKI.js (keys, CSR, self-signed certificate, CMS sign, verify, decode)
 ├─ AFIP clients: WsaaClient, WsfeClient, PadronClient over an AfipTransport
 │     ├─ RelayTransport  → POST /api/afip/<target> (same origin)
 │     └─ SimulatedAfip   (demo, in the browser)
 │   Both are wrapped by DebugRecorder (feeds the debug drawer), and that by
 │   withRelaySignature (X-Relay-* headers, signed with the workspace key)
 ├─ Data: PGliteWorker (leader tab) → db.worker.ts → PGlite idb://facturador-<workspace>
 ├─ Sync: SyncService (leader tab) → encrypted bundles → RelayMailbox → /api/sync/<env>/<cuit>/bundles
 │     (MemoryMailbox with a simulated register in the demo)
 │   LiveService (leader tab) → LiveMesh → one RTCPeerConnection per online register (STUN only, no TURN),
 │     found through encrypted signals on /api/sync/<env>/<cuit>/signals; pairing rooms; live panel
 ├─ Cash drawer: CajaRepo totals the authorized invoices since the last closing
 └─ Platform: install guides, storage persistence, backups (File System Access, share, download)

Firebase Hosting
 ├─ rewrite /api/afip/** → Cloud Function `afipRelay` → certificate gate (AFIP's CA pinned) → one of six AFIP URLs
 └─ rewrite /api/sync/** → Cloud Function `syncMailbox` → same gate + CUIT check → Firestore
        (bundles, signals and pairing rooms; the new device's side of a pairing room is the one route without the gate)
```

Some names in the code are the Spanish terms of the trade: *caja* is a register, or its cash drawer; *comprobante* and
*factura*, an invoice; *punto de venta*, the point-of-sale number that AFIP assigns; *cierre*, a drawer closing.

### Two languages

The Spanish text is written where it is used and is the key of its English one (`src/app/core/i18n/`):
`tr('Guardar')`. A text without English does not compile, in templates too. The English texts are a separate chunk that
loads only when they are used. A visit starts in the language of a `?lang=en` or `?lang=es` link, else the one chosen
before, else the browser's. Printed invoices stay in Spanish, because they are fiscal documents, and so does what AFIP
answers.

### Tabs and PGlite 0.6.1

Every tab of a workspace uses one PGlite, run by the leader tab's worker (`db.worker.ts`). The worker works around three
problems PGlite 0.6.1 has when several tabs share it (`src/app/data/leader-tab-guard.ts`):

- a lock that PGlite grants to a tab that has already closed is released, instead of hanging every tab;
- a closed tab's open transaction is rolled back before the next tab runs, so its partial writes are never committed;
- the leader syncs IndexedDB only when asked, plus each COMMIT while the lock is held, instead of after every protocol
  message. `Database.save()` still resolves only once its COMMIT is on disk.

They rely on PGlite's internals, so PGlite stays pinned at `0.6.1`, and a test fails if the installed version changes.

## The certificate passphrase

The AFIP signing key is kept as a non-extractable `CryptoKey`. Its PKCS#8 is stored only encrypted, for backups and for
recovering the key, with a key derived from the passphrase by Argon2id: RFC 9106's second recommended option (m = 64 MiB,
t = 3, p = 4), computed by `hash-wasm` in a worker. Copies encrypted with the earlier PBKDF2-SHA256 still open, and are
protected again with Argon2id on their next unlock.

## The relay's certificate gate

The relay is reachable from the internet, so it decides for itself what to forward. Every request must carry three
headers, added by the browser:

| Header | Value |
|---|---|
| `X-Relay-Cert` | the workspace certificate, base64 DER |
| `X-Relay-Time` | the client time, epoch milliseconds |
| `X-Relay-Signature` | RSASSA-PKCS1-v1_5/SHA-256 signature of `facturador-relay-v2⏎<target>⏎<SOAPAction>⏎<time>⏎<sha256 hex of the body>` |

The relay forwards the request only if the certificate was issued by AFIP's CA for the target's environment and is valid
now, the time is within 10 minutes, and the signature matches the target, SOAPAction and body. Anything else gets `401` with `X-Relay-Error: <reason>` and never
reaches AFIP. The relay holds no secret and no state. Revocation is not checked: AFIP itself refuses a revoked certificate
at login. Forwarding is rate limited per signing certificate and per AFIP environment.

AFIP's certificates are not in this repository, only their SHA-256 fingerprints. `functions/tools/pin-afip-ca.mjs` writes
`functions/src/afip-ca.ts` from the files AFIP publishes, and refuses any that does not match. No key of any kind is
stored here: the tests make their own certificates and keys on every run.

## Sync

### The mailbox

`syncMailbox` (`functions/src/mailbox.ts`) lets the registers of one business exchange end-to-end encrypted bundles. It
stores only ciphertext, in a Firestore database that denies all client access, and a TTL policy removes bundles after 180
days. It uses the same certificate gate, and also requires the certificate's CUIT to match the CUIT in the path.

**Registers** (`/cajas`) turns sync on: name this register, then create a group (a new AES-GCM group key) or join one with
the pairing code that another register shows. The engine (`src/app/sync/sync-service.ts`) announces the register, pushes
its pending changes in bundles of at most 500 events, then pulls page by page, saving the cursor after every page. Only
the database's leader tab runs cycles, one at a time: every 30 seconds while its page is visible and online, on startup,
when the page is shown again or the connection comes back, and whenever another tab asks.

Other registers' invoices are read-only. What makes an invoice a copy is the register it came from, never its point of
sale: a register keeps numbering, recovering and closing the invoices it issued under an earlier one. Turning sync off and
on again gives the register a new id, and it announces, with each old id's signature, that the new id replaces them.

### Register signatures

Every register signs what it sends, so a member of the group cannot write in another's name, not even when it relays the
other's events (`src/app/sync/register-identity.ts`).

- **The id is the key.** Turning sync on makes an Ed25519 key pair with Web Crypto. The private key is not extractable and
  stays in that browser. The register id is a hash of the public key, so the id itself says which key may sign for it:
  there is no key directory.
- **What is signed.** Every event, the live signals (so a WebRTC link is with the register it names), and the word of an
  old id that a new one replaces it. Each proof carries its public key and is checked before anything is stored, whether
  it came from the mailbox, a live link or a snapshot. The Registers page lists what was refused.
- **Invoices have one owner.** Only the register that issued an invoice, or one it proved replaces it, can change the
  copies. Products and clients are shared: any register can edit them, under its own name.
- **What it does not stop.** Whoever has the group code can still join as a new register. A member can hold events back.
  The first register to send an invoice id owns it. There is no way to remove a member but a new group.

### Live sync over WebRTC

Registers of a group that are online at the same time also exchange their encrypted events directly, in about a second
(`src/app/sync/live/`). The mailbox stays as the fallback for registers that are not online together or cannot connect,
and an event that arrives by both paths is applied once.

- **Finding each other.** While sync is on and a page is visible and online, the leader tab sends an encrypted `hello`
  every 30 seconds and polls for signals every 10 seconds (every second while a link is connecting). Of each pair of online
  registers, the one with the lower id sends the offer. Offers, answers and ICE candidates travel as encrypted signals that
  expire after 2 minutes. Ages are judged on the server's clock, whose offset each register estimates NTP-style from its
  own requests, so a device with a wrong clock still links.
- **The link.** One `RTCPeerConnection` per pair of online registers (a full mesh), with STUN only and no TURN, and one
  ordered, reliable data channel. Every message is encrypted with a key derived for that connection and cut into frames of
  at most 16 KiB. Live bundles are the mailbox's own bundles, applied by the same code. When two registers cannot connect,
  they keep syncing through the mailbox, and offers space out from 30 seconds to 10 minutes.
- **Forwarding** (epidemic broadcast trees, from Secure Scuttlebutt). Each register receives each register's events from
  exactly one connected peer: the origin itself when connected, otherwise the peer that holds the most of it. In a full
  mesh each event reaches each register once; a missing link costs one relay instead of a wait for the mailbox.
- **Tabs.** Only the leader tab runs the mesh. It sends the live state to the other tabs over a BroadcastChannel, so the
  live panel (`/cajas/en-vivo`) works in any tab.

![Live registers: this register and a simulated one, connected directly](docs/images/live-registers.png)

### Pairing a new register

On a register that is online, **Pair a new register** opens a pairing room for 10 minutes. On the new device, Settings
starts with **Join a group of registers** while there is no company: type the group's code and a name. The code is the
group key: it finds the room and encrypts its signals, so the server can neither read nor guess them. When the link opens,
the online register asks for consent, and nothing is sent before it.

It then sends the company, the AFIP environment and a compacted copy of the group's data: for each invoice and register
its latest event, and for each product and client the events with each column's latest value, all signed by the registers
that wrote them. The new device stores it all in one transaction, or nothing if the transfer is cut. It then waits for its
own certificate and point of sale before it syncs or invoices.

A browser that gathers no ICE candidate at all (Firefox on Linux with no IPv6 default route,
[bug 2047344](https://bugzilla.mozilla.org/show_bug.cgi?id=2047344)) cannot pair with STUN only. It says so and suggests
Chrome or Edge.

### Merging and recovery

- **Per-column clocks.** Products and clients keep one hybrid logical clock per column, so two registers editing different
  fields of the same row both keep their edit. Linked columns (a price and its VAT treatment, a document's type and number)
  share one clock and merge as one value. A price that a concurrent edit replaced is listed on the Registers page.
- **Quarantine.** An event stamped more than 10 minutes ahead of local time waits until local time catches up.
- **Coverage.** What a register has of each register's log is the highest sequence below which nothing is missing, never
  just the highest sequence seen.
- **Expired history.** The mailbox answers `410` to a cursor older than its 180 days. The register then asks an online one
  for a resync: the same compacted transfer as pairing, which keeps its own unsent changes.
- **Overlap.** Each pull starts 5 seconds before the cursor and drops the bundles it has already seen, so a bundle
  committed late is not skipped.
- **Derived keys.** The group key only derives keys (HKDF-SHA256): bundles, signals, the pairing room and the fingerprint
  each get their own, and the live key is derived per connection from random salts of both sides.
- **Divergence check.** Every 5 minutes, connected registers compare a hash per table of the synced rows' keys and clocks,
  and the live panel says whether their data matches.

### Routes

All of them need the certificate gate and the CUIT check, except the new device's side of a pairing room. Each has its own
rate limits.

| Route | Use |
|---|---|
| `GET`, `POST /api/sync/<env>/<cuit>/bundles` | pulls and pushes encrypted bundles |
| `GET`, `POST /api/sync/<env>/<cuit>/signals` | lists the signals for a register (with the server's time), stores one (at most 16 KiB; expires after 2 minutes) |
| `POST /api/sync/<env>/<cuit>/pairing` | a member opens a pairing room, for 10 minutes |
| `DELETE /api/sync/<env>/<cuit>/pairing/<roomId>` | the member closes it |
| `GET`, `POST /api/sync/<env>/<cuit>/pairing/<roomId>/signals` | the member's side of the room |
| `GET`, `POST /api/sync/pair/<roomId>/signals` | the new device's side, without a certificate, only while a member's room is open |

## Local development

Use Node 24.

```bash
npm install
npm start          # http://localhost:4200
```

The relay is not available in development, so use the demo workspace. To exercise the functions, run them in the Firebase
emulators.

## Tests

```bash
npm test                          # unit tests (ng test, Vitest)
# Once, before the next two: npm ci --prefix functions, and AFIP's certificates (see functions/tools/pin-afip-ca.mjs)
npm run test:functions            # relay and mailbox function tests
npm run test:functions:emulator   # the same, plus the Firestore stores on the emulator (needs the Firebase CLI and Java)

# Browser tests run against the production build:
npx ng build
npm run serve:dist -- 4300 &     # serves dist/facturador/browser with the headers of firebase.json
npm run e2e                      # demo flow, register sync, durability after a save, two tabs
npm run e2e:english              # every page in English: no Spanish left on screen, axe, and three window widths
npm run audit:axe                # axe-core, WCAG 2.2 AA, light and dark
npm run e2e:live                 # two real RTCPeerConnections in headless Chrome exchange a bundle (no server needed)
npm run e2e:pairing              # pairing between two browsers
```

On another port, pass it to both: `npm run serve:dist -- 4357 &` and `BASE_URL=http://localhost:4357 npm run e2e`. The
browser tests use `puppeteer-core` with `/usr/bin/google-chrome` (override with `CHROME_PATH`) and a fresh temporary profile
on every run. Their screenshots go to `tools/e2e/out/`.

The scaling benchmark behind the paper is `docs/paper/scaling-bench.spec.ts`, and its results are `scaling-bench.json`.

## Deploying your own

You need a Firebase project with a Firestore database named `facturador`, and AFIP's certificates (see
`functions/tools/pin-afip-ca.mjs`). `.firebaserc` is not in the repository: the first two commands write yours. Put your
own address in `ALLOWED_ORIGINS` (`functions/src/relay.ts`).

```bash
firebase use --add
firebase target:apply hosting app <your hosting site>
npx ng build && firebase deploy --only hosting:app,functions:facturador,firestore
```

Deploy the functions, the client and the Firestore TTL policies together. Cloud Run has to accept requests without an
identity for both functions; the certificate gate is what protects them. A function that only your deployment has goes in
`functions/src/local.ts`, which git ignores.

## Known limitations

- **No stock control.** Products have a price and a VAT treatment, nothing more.
- **PGlite is pinned to exactly `0.6.1`.** Minor versions change the on-disk format. To upgrade: export a `.sql` backup in
  the app, bump the version, then edit the version path in **both** `angular.json` (the PGlite assets entry) and
  `src/app/data/pglite-assets.ts`. Run the tests, open the app on a fresh browser profile, restore the backup, and only
  then deploy.
- **iPhone is untested.** The install guide and the share-based backup for iOS Safari are written from documentation.
- **The AFIP guide needs checking.** The steps for generating and delegating a certificate are written from documentation
  and have to be checked against AFIP's live screens before real use.
- **The private-window check is a heuristic.** Browsers do not say it directly, so it can be wrong either way.
- **Old history needs another register online.** The mailbox keeps 180 days of changes. Anything older comes from another
  register of the group that is online at the same time.
- **No TURN.** Registers that cannot reach each other through STUN keep syncing through the mailbox every 30 seconds, and
  pairing needs a network that allows a direct connection.
- **Clocks.** Invoices carry the device's date, so the app says when a clock is more than 30 seconds off the server's.
  Pairing needs both clocks within 2 minutes of each other. A register whose clock once ran days ahead keeps those stamps,
  and the others hold its later events until their time reaches them.
- **A backup older than a resync.** Restoring one loses the rows that came only from that transfer. The divergence check
  flags it.
- **Events are signed, but not chained by hash.** A member can hold events back without the others noticing.
- **The signing key lives in IndexedDB**, as a non-extractable `CryptoKey`. That protects it from export through the
  browser, not from someone with access to the user's profile on disk who can run code in the page's origin.

## License

[MIT](LICENSE)
