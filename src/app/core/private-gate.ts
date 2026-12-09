import type { Workspace } from '../data/models';

export type PrivateGate = 'block' | 'banner' | 'none';

export const PRIVATE_ACK_KEY = 'fac.privateOk';

/**
 * Spec §9: a private window wipes everything on close. The real workspace is blocked (unless the user
 * acknowledged the risk, for false positives); the demo only gets a banner because its data is disposable.
 */
export function privateModeGate(
  workspace: Workspace | null,
  privateMode: boolean,
  acknowledged: boolean,
): PrivateGate {
  if (!privateMode) return 'none';
  if (workspace === 'demo') return 'banner';
  if (workspace === 'real') return acknowledged ? 'none' : 'block';
  return 'none';
}
