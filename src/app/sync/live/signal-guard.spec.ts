import { toBase64 } from '../../crypto/pem';
import { generateGroupKey, openJson, sealJson } from '../sync-crypto';
import { deriveSyncKeys, signalAad } from '../sync-keys';
import type { SignalKind } from '../sync-types';
import { CLOSED_SESSION_KEEP_MS, SIGNAL_MAX_AGE_MS, type SignalBody, SignalGuard, openSignal, parseSignalBody, sealSignal } from './signal-guard';
import { TEST_IDS, testIdentity } from '../test-registers.spec-util';

const CUIT = '20111111112';
const [A, B] = TEST_IDS;
const SESSION = '0b1c2d3e-4f50-4617-8293-a4b5c6d7e8f9';
const JOINER = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const AT = 1_796_500_000_000;
const SDP = 'v=0\r\no=- 4611731400430051336 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=group:BUNDLE 0\r\n';
const salt = (bytes = 16) => toBase64(crypto.getRandomValues(new Uint8Array(bytes)));
const CANDIDATE: RTCIceCandidateInit = {
  candidate: 'candidate:842163049 1 udp 1677729535 203.0.113.7 54321 typ srflx raddr 0.0.0.0 rport 0 generation 0',
  sdpMid: '0',
  sdpMLineIndex: 0,
  usernameFragment: 'a1b2',
};

const hello: SignalBody = { kind: 'hello', session: SESSION, at: AT };
const offer: SignalBody = { kind: 'offer', session: SESSION, at: AT, sdp: SDP, salt: salt(), joinerId: JOINER };
const memberOffer: SignalBody = { kind: 'offer', session: SESSION, at: AT, sdp: SDP, salt: salt() };
const answer: SignalBody = { kind: 'answer', session: SESSION, at: AT, sdp: SDP, salt: salt() };
const ice: SignalBody = { kind: 'ice', session: SESSION, at: AT, candidates: [CANDIDATE, { candidate: '', sdpMid: null, sdpMLineIndex: null }] };

const aadOf = (b: SignalBody) => signalAad('homo', CUIT, A, b.kind === 'hello' ? null : B, b.kind);

describe('signal-guard', () => {
  it('seal then open round-trips each kind', async () => {
    const { signals } = await deriveSyncKeys(await generateGroupKey());
    for (const body of [hello, offer, memberOffer, answer, ice]) {
      const sealed = await sealSignal(signals, aadOf(body), body);
      expect(Object.keys(sealed).sort()).toEqual(['ct', 'iv']);
      // Only ciphertext leaves: neither the SDP nor the session is readable in it.
      expect(atob(sealed.ct)).not.toContain('v=0');
      expect(atob(sealed.ct)).not.toContain(SESSION);
      expect(await openSignal(signals, aadOf(body), sealed, body.kind)).toEqual(body);
    }
  });

  it('another key, another AAD (env, cuit, from, to, kind) or a kind mismatch gives null', async () => {
    const group = await generateGroupKey();
    const { signals, bundles } = await deriveSyncKeys(group);
    const other = (await deriveSyncKeys(await generateGroupKey())).signals;
    const aad = signalAad('homo', CUIT, A, B, 'offer');
    const sealed = await sealSignal(signals, aad, offer);
    expect(await openSignal(signals, aad, sealed, 'offer')).toEqual(offer);

    expect(await openSignal(other, aad, sealed, 'offer')).toBeNull();
    expect(await openSignal(bundles, aad, sealed, 'offer')).toBeNull();
    const wrongAads = [
      signalAad('prod', CUIT, A, B, 'offer'),
      signalAad('homo', '20222222223', A, B, 'offer'),
      signalAad('homo', CUIT, B, B, 'offer'),
      signalAad('homo', CUIT, A, A, 'offer'),
      signalAad('homo', CUIT, A, null, 'offer'),
      signalAad('homo', CUIT, A, B, 'answer'),
    ];
    for (const wrong of wrongAads) expect(await openSignal(signals, wrong, sealed, 'offer')).toBeNull();

    // An offer body sealed under the answer's AAD (a sender that mislabels it): the envelope's kind must match.
    const answerAad = signalAad('homo', CUIT, A, B, 'answer');
    const mislabelled = await sealJson(signals, answerAad, offer);
    expect(await openSignal(signals, answerAad, mislabelled, 'answer')).toBeNull();
    // Tampered or truncated ciphertext, a bad IV, or something that is not a signal body at all.
    const ct = Uint8Array.from(atob(sealed.ct), (c) => c.charCodeAt(0));
    ct[0] ^= 1;
    expect(await openSignal(signals, aad, { iv: sealed.iv, ct: toBase64(ct) }, 'offer')).toBeNull();
    expect(await openSignal(signals, aad, { iv: sealed.iv, ct: sealed.ct.slice(0, 8) }, 'offer')).toBeNull();
    expect(await openSignal(signals, aad, { iv: 'not base64!', ct: sealed.ct }, 'offer')).toBeNull();
    expect(await openSignal(signals, aad, await sealJson(signals, aad, { hola: 1 }), 'offer')).toBeNull();
  });

  it('parseSignalBody refuses a bad session, a 15-byte salt, 21 candidates, a 13 KiB sdp', () => {
    expect(parseSignalBody({ ...hello, session: 'not-a-uuid' }, 'hello')).toBeNull();
    expect(parseSignalBody({ kind: 'hello', at: AT }, 'hello')).toBeNull();
    expect(parseSignalBody({ ...answer, salt: salt(15) }, 'answer')).toBeNull();
    expect(parseSignalBody({ ...answer, salt: salt(17) }, 'answer')).toBeNull();
    const twenty = Array.from({ length: 20 }, () => CANDIDATE);
    expect(parseSignalBody({ ...ice, candidates: twenty }, 'ice')).toEqual({ ...ice, candidates: twenty });
    expect(parseSignalBody({ ...ice, candidates: [...twenty, CANDIDATE] }, 'ice')).toBeNull();
    const kib12 = `v=0\r\n${'a'.repeat(12 * 1024 - 5)}`;
    expect(kib12.length).toBe(12 * 1024);
    expect(parseSignalBody({ ...answer, sdp: kib12 }, 'answer')).toEqual({ ...answer, sdp: kib12 });
    expect(parseSignalBody({ ...answer, sdp: 'a'.repeat(13 * 1024) }, 'answer')).toBeNull();
    // 12 KiB counts bytes, not characters.
    expect(parseSignalBody({ ...answer, sdp: 'ñ'.repeat(6 * 1024 + 1) }, 'answer')).toBeNull();
  });

  it('parseSignalBody checks every field, keeps only the known ones, and refuses a body of another kind', () => {
    const kinds: SignalKind[] = ['hello', 'offer', 'answer', 'ice'];
    for (const v of [null, undefined, 'hello', 7, [hello], {}]) {
      for (const k of kinds) expect(parseSignalBody(v, k)).toBeNull();
    }
    expect(parseSignalBody(hello, 'offer')).toBeNull();
    expect(parseSignalBody(offer, 'answer')).toBeNull();
    expect(parseSignalBody({ ...hello, kind: 'bye' }, 'hello')).toBeNull();
    for (const at of [1.5, 2 ** 53, '1796500000000', null, Number.NaN]) {
      expect(parseSignalBody({ ...hello, at }, 'hello')).toBeNull();
    }
    expect(parseSignalBody({ ...offer, joinerId: 'nope' }, 'offer')).toBeNull();
    expect(parseSignalBody({ ...offer, joinerId: null }, 'offer')).toBeNull();
    expect(parseSignalBody({ ...offer, sdp: 5 }, 'offer')).toBeNull();
    expect(parseSignalBody({ ...offer, salt: 'not base64!' }, 'offer')).toBeNull();
    expect(parseSignalBody({ ...ice, candidates: 'x' }, 'ice')).toBeNull();
    expect(parseSignalBody({ ...ice, candidates: [{ candidate: 'x'.repeat(1025) }] }, 'ice')).toBeNull();
    expect(parseSignalBody({ ...ice, candidates: [{ candidate: 'x'.repeat(1024) }] }, 'ice')).toEqual({ ...ice, candidates: [{ candidate: 'x'.repeat(1024) }] });
    expect(parseSignalBody({ ...ice, candidates: [{ sdpMid: '0' }] }, 'ice')).toBeNull();
    expect(parseSignalBody({ ...ice, candidates: [{ ...CANDIDATE, sdpMLineIndex: 'zero' }] }, 'ice')).toBeNull();
    expect(parseSignalBody({ ...ice, candidates: [null] }, 'ice')).toBeNull();
    // Unknown fields are dropped, at the top and in each candidate.
    expect(parseSignalBody({ ...hello, extra: 'x' }, 'hello')).toEqual(hello);
    expect(parseSignalBody({ ...ice, candidates: [{ ...CANDIDATE, extra: 1 }] }, 'ice')).toEqual({ ...ice, candidates: [CANDIDATE] });
    // A session id in upper case is still a uuid.
    expect(parseSignalBody({ ...hello, session: SESSION.toUpperCase() }, 'hello')).toEqual({ ...hello, session: SESSION.toUpperCase() });
  });

  it('sealSignal refuses a body its receivers would refuse, before anything is sealed', async () => {
    const { signals } = await deriveSyncKeys(await generateGroupKey());
    const bad = { ...answer, sdp: 'a'.repeat(13 * 1024) } as SignalBody;
    await expect(sealSignal(signals, aadOf(bad), bad)).rejects.toBeInstanceOf(RangeError);
  });

  it('SignalGuard drops a body 2 minutes and 1 ms old or 2 minutes and 1 ms ahead, and any signal of a closed session', () => {
    expect(SIGNAL_MAX_AGE_MS).toBe(120_000);
    let now = AT;
    const guard = new SignalGuard(() => now);
    const at = (ms: number): SignalBody => ({ kind: 'hello', session: SESSION, at: ms });
    expect(guard.accept(at(AT - SIGNAL_MAX_AGE_MS))).toBe(true);
    expect(guard.accept(at(AT + SIGNAL_MAX_AGE_MS))).toBe(true);
    expect(guard.accept(at(AT - SIGNAL_MAX_AGE_MS - 1))).toBe(false);
    expect(guard.accept(at(AT + SIGNAL_MAX_AGE_MS + 1))).toBe(false);

    guard.closeSession(SESSION);
    expect(guard.accept(at(AT))).toBe(false);
    expect(guard.accept({ ...offer, session: SESSION, at: AT })).toBe(false);
    expect(guard.accept({ ...hello, session: JOINER, at: AT })).toBe(true);
    now += 90_000;
    expect(guard.accept(at(now))).toBe(false);
    // The default clock is the real one.
    expect(new SignalGuard().accept({ ...hello, session: JOINER, at: Date.now() })).toBe(true);
  });

  it('SignalGuard keeps a closed session 10 minutes, long after every signal of it is refused by age, then forgets it', () => {
    expect(CLOSED_SESSION_KEEP_MS).toBe(600_000);
    let now = AT;
    const guard = new SignalGuard(() => now);
    guard.closeSession(SESSION);
    now += 60_000;
    guard.closeSession(JOINER);
    now = AT + CLOSED_SESSION_KEEP_MS;
    expect(guard.accept({ ...hello, at: now })).toBe(false);
    // A replay of the session's own signals is refused by its age by now.
    expect(guard.accept({ ...hello, at: AT })).toBe(false);
    now += 1;
    expect(guard.accept({ ...hello, at: AT })).toBe(false);
    // Forgotten (the set stays bounded): only a holder of the key could seal a fresh body for it.
    expect(guard.accept({ ...hello, at: now })).toBe(true);
    expect(guard.accept({ ...hello, session: JOINER, at: now })).toBe(false);
    // Closing it again keeps it another 10 minutes.
    guard.closeSession(SESSION.toUpperCase());
    now += CLOSED_SESSION_KEEP_MS;
    expect(guard.accept({ ...hello, at: now })).toBe(false);
    expect(guard.accept({ ...hello, session: JOINER, at: now })).toBe(true);
  });

  it("a member's signal opens only with its sender's proof, over that AAD and every field of the body", async () => {
    const { signals } = await deriveSyncKeys(await generateGroupKey());
    const aad = signalAad('homo', CUIT, A, B, 'ice');
    const body: SignalBody = { kind: 'ice', session: SESSION, at: 5, candidates: [{ candidate: 'candidate:1', sdpMid: '0', sdpMLineIndex: 0, usernameFragment: null }] };
    const a = await testIdentity(A);
    const sealed = await sealSignal(signals, aad, body, a);
    expect(await openSignal(signals, aad, sealed, 'ice', A)).toEqual(body);
    // A pairing room asks for no proof.
    expect(await openSignal(signals, aad, sealed, 'ice')).toEqual(body);
    expect(await openSignal(signals, aad, await sealSignal(signals, aad, body), 'ice')).toEqual(body);

    expect(await openSignal(signals, aad, await sealSignal(signals, aad, body), 'ice', A)).toBeNull();
    expect(await openSignal(signals, aad, await sealSignal(signals, aad, body, await testIdentity(B)), 'ice', A)).toBeNull();
    const value = (await openJson(signals, aad, sealed)) as Record<string, unknown>;
    for (const change of [{ at: 6 }, { session: JOINER }, { candidates: [] }, { sig: undefined }]) {
      expect(await openSignal(signals, aad, await sealJson(signals, aad, { ...value, ...change }), 'ice', A), JSON.stringify(change)).toBeNull();
    }
    const other = signalAad('homo', CUIT, A, null, 'ice');
    expect(await openSignal(signals, other, await sealJson(signals, other, value), 'ice', A)).toBeNull();
  });
});
