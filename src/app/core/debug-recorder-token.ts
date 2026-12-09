import { InjectionToken } from '@angular/core';
import { DebugRecorder } from '../afip/debug-recorder';

/** The app-wide recorder of AFIP exchanges (debug drawer). WorkspaceService clears it on every workspace switch. */
export const DEBUG_RECORDER = new InjectionToken<DebugRecorder>('DEBUG_RECORDER', {
  providedIn: 'root',
  factory: () => new DebugRecorder(),
});
