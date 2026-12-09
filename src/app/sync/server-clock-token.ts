import { InjectionToken } from '@angular/core';
import { ServerClock } from './server-clock';

/** The app's one ServerClock: every signed sync request and every live poll feed it; the cycle and the mesh read it. */
export const SERVER_CLOCK = new InjectionToken<ServerClock>('SERVER_CLOCK', { providedIn: 'root', factory: () => new ServerClock() });
