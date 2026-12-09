import type { LiveScope } from '../sync-keys';

/**
 * A live connection to one other register, as the mesh and pairing see it (spec "Live link between members"). PeerLink
 * (peer-link.ts) is the WebRTC one; tests use in-memory fakes through LinkFactory.
 *
 * Loaded by the WebRTC browser test as is: no Angular, no PGlite, only relative imports.
 */

export type LinkState = 'connecting' | 'open' | 'closed';

/**
 * Why a link that never opened closed, when it was the connection: `no_candidates` when this side gathered no ICE
 * candidate at all (a browser that cannot make direct connections; with STUN only nothing can route around it),
 * `unreachable` when it gathered some but no path to the peer worked before the connect timeout.
 */
export type LinkFailure = 'no_candidates' | 'unreachable';

export interface LiveLink {
  readonly peerId: string;
  /** The negotiation's session id, as the signals carry it. */
  readonly session: string;
  readonly state: LinkState;
  /** Resolves once the message is on the channel; rejects when the link is not open, or the message is over 4 MiB sealed. */
  send(message: unknown): Promise<void>;
  onMessage: ((message: unknown) => void) | null;
  /** Called on each change: `open` at most once, then `closed` once (a link can close without ever opening). */
  onState: ((s: LinkState) => void) | null;
  close(): void;
}

/** What one side of a negotiation sends the other, before the signal layer adds the session and time and seals it. */
export type LinkSignal =
  | { kind: 'offer'; sdp: string; salt: string }
  | { kind: 'answer'; sdp: string; salt: string }
  | { kind: 'ice'; candidates: RTCIceCandidateInit[] };

export interface LinkOptions {
  role: 'offerer' | 'answerer';
  selfId: string;
  peerId: string;
  session: string;
  scope: LiveScope;
  /** The group key: the link derives its own key from it (deriveLiveKey) and keeps nothing else of it. */
  groupKey: CryptoKey;
  sendSignal: (s: LinkSignal) => Promise<void>;
}

export interface SignalingLink extends LiveLink {
  /** The offerer sends its offer; the answerer waits for one. Never rejects: a failure closes the link. */
  start(): Promise<void>;
  /** A signal from the peer, already opened and checked. Never rejects: a malformed one closes the link. */
  handleSignal(s: LinkSignal): Promise<void>;
  /** Set when the link closed before it ever opened because the connection failed or timed out; null otherwise. */
  readonly failure: LinkFailure | null;
}

export type LinkFactory = (o: LinkOptions) => SignalingLink;
