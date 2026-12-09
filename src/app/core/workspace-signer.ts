import type { RelaySigner } from '../afip/relay-signature';
import type { KeyStore } from '../crypto/key-store';
import type { Workspace } from '../data/models';

/**
 * The key and certificate that sign requests to the relay and to the sync mailbox, or null while the workspace has
 * no certificate. Shared by AfipContext and SyncService so both sign with the same identity.
 */
export async function workspaceRelaySigner(keyStore: KeyStore, workspace: Workspace | null): Promise<RelaySigner | null> {
  if (!workspace) return null;
  const stored = await keyStore.get(workspace);
  return stored?.certificatePem ? { privateKey: stored.privateKey, certificatePem: stored.certificatePem } : null;
}
