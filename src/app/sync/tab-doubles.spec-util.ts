import type { RegisterIdentity } from './register-identity';
import type { GroupKeyStore, SyncChannel, SyncMessage } from './sync-service';

/**
 * BroadcastChannel stand-in: delivers each message to the other channels of the same name, as a task, in the order it
 * was posted (as BroadcastChannel does). Each receiver queues what it gets and one timer delivers the queue: fake timers
 * give a 0 ms timeout set during a timer callback 1 ms more than one set outside it, so separate timers could let a
 * later message overtake an earlier one.
 */
export class FakeBus {
  readonly posted: SyncMessage[] = [];
  private readonly members = new Set<FakeChannel>();
  private readonly inboxes = new Map<FakeChannel, SyncMessage[]>();
  readonly factory = (name: string): SyncChannel => {
    const c = new FakeChannel(name, this);
    this.members.add(c);
    return c;
  };
  deliver(from: FakeChannel, data: SyncMessage): void {
    this.posted.push(data);
    for (const m of this.members) {
      if (m === from || m.name !== from.name || m.closed) continue;
      const copy = JSON.parse(JSON.stringify(data)) as SyncMessage;
      const inbox = this.inboxes.get(m);
      if (inbox !== undefined) {
        inbox.push(copy);
        continue;
      }
      this.inboxes.set(m, [copy]);
      setTimeout(() => {
        const queued = this.inboxes.get(m) ?? [];
        this.inboxes.delete(m);
        for (const message of queued) if (!m.closed) m.onmessage?.({ data: message });
      }, 0);
    }
  }
}

export class FakeChannel implements SyncChannel {
  onmessage: ((e: { data: SyncMessage }) => void) | null = null;
  closed = false;
  constructor(
    readonly name: string,
    private readonly bus: FakeBus,
  ) {}
  postMessage(data: SyncMessage): void {
    if (this.closed) throw new Error('closed');
    this.bus.deliver(this, data);
  }
  close(): void {
    this.closed = true;
  }
}

/** This device's sync keys, in memory (SyncKeyStore's stand-in). */
export function memoryKeys(): GroupKeyStore & { keys: Map<string, CryptoKey>; identities: Map<string, RegisterIdentity> } {
  const keys = new Map<string, CryptoKey>();
  const identities = new Map<string, RegisterIdentity>();
  return {
    keys,
    identities,
    get: async (w) => keys.get(w) ?? null,
    put: async (w, k) => void keys.set(w, k),
    delete: async (w) => void keys.delete(w),
    getIdentity: async (id) => identities.get(id.toLowerCase()) ?? null,
    putIdentity: async (i) => void identities.set(i.id, i),
  };
}
