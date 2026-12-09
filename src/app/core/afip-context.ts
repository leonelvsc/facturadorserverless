import { Service, Signal, computed, inject } from '@angular/core';
import { tr } from './i18n/tr';
import { AFIP_TARGET_URLS, AfipEnv, AfipTransport } from '../afip/transport';
import { PadronClient } from '../afip/padron-client';
import { RelaySigner, withRelaySignature } from '../afip/relay-signature';
import { RelayTransport } from '../afip/relay-transport';
import { SimulatedAfip } from '../afip/simulated/simulated-afip';
import { SigningIdentity, WsaaClient } from '../afip/wsaa-client';
import { WsfeClient } from '../afip/wsfe-client';
import { Database } from '../data/database';
import { SimStateRepo } from '../data/repos/sim-state-repo';
import { TicketCacheRepo } from '../data/repos/ticket-cache-repo';
import { DEBUG_RECORDER } from './debug-recorder-token';
import { DEMO_PADRON } from './demo-identity';
import { KEY_STORE } from './key-store-token';
import { WorkspaceService } from './workspace';
import { workspaceRelaySigner } from './workspace-signer';

const SIMULATOR_DESTINATION = 'AFIP simulado (en tu navegador)';

interface AfipStack {
  env: AfipEnv;
  transport: AfipTransport;
  wsaa: WsaaClient;
  wsfe: WsfeClient;
  padron: PadronClient;
}

/** The AFIP side of the active workspace: simulator in demo, relay in real, always recorded for the debug drawer. */
@Service()
export class AfipContext {
  private readonly workspace = inject(WorkspaceService);
  private readonly db = inject(Database);
  private readonly keyStore = inject(KEY_STORE);

  readonly recorder = inject(DEBUG_RECORDER);

  /** The in-browser AFIP (demo only); the debug UI uses it for "simular rechazo" and "simular caída". */
  readonly simulator: Signal<SimulatedAfip | null> = computed(() =>
    this.workspace.current() === 'demo' && this.db.ready()
      ? new SimulatedAfip({ store: new SimStateRepo(this.db), padron: DEMO_PADRON })
      : null,
  );

  private readonly stack = computed<AfipStack>(() => {
    const current = this.workspace.current();
    if (!current) throw new Error(tr('No hay un espacio de trabajo elegido'));
    const sim = this.simulator();
    const env: AfipEnv = current === 'real' && this.workspace.company()?.environment === 'prod' ? 'prod' : 'homo';
    // The relay forwards only requests signed with the workspace certificate. The signature wraps the recorded
    // transport so the debug drawer shows it; the demo signs too, to show the same thing, and its simulator ignores it.
    const signer = () => this.relaySigner();
    const transport = sim
      ? withRelaySignature(this.recorder.wrap(sim, () => tr(SIMULATOR_DESTINATION), { simulated: true }), signer, { optional: true })
      : withRelaySignature(
          this.recorder.wrap(new RelayTransport(), (req) => `relay → ${new URL(AFIP_TARGET_URLS[req.target]).host}`),
          signer,
        );
    return {
      env,
      transport,
      wsaa: new WsaaClient(transport, new TicketCacheRepo(this.db)),
      wsfe: new WsfeClient(transport, env),
      padron: new PadronClient(transport, env),
    };
  });

  transport(): AfipTransport {
    return this.stack().transport;
  }

  env(): AfipEnv {
    return this.stack().env;
  }

  wsaa(): WsaaClient {
    return this.stack().wsaa;
  }

  wsfe(): WsfeClient {
    return this.stack().wsfe;
  }

  padron(): PadronClient {
    return this.stack().padron;
  }

  /** The key and certificate that sign requests to the relay, or null while the workspace has no certificate. */
  private relaySigner(): Promise<RelaySigner | null> {
    return workspaceRelaySigner(this.keyStore, this.workspace.current());
  }

  /** The signing identity of the active workspace, or null while it has no certificate. */
  async identity(): Promise<SigningIdentity | null> {
    const current = this.workspace.current();
    const cuit = this.workspace.company()?.cuit;
    if (!current || !cuit) return null;
    const stored = await this.keyStore.get(current);
    if (!stored?.certificatePem) return null;
    return { cuit, privateKey: stored.privateKey, certificatePem: stored.certificatePem };
  }
}
