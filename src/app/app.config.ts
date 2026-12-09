import { ApplicationConfig, inject, isDevMode, provideAppInitializer, provideBrowserGlobalErrorListeners } from '@angular/core';
import { provideServiceWorker } from '@angular/service-worker';
import { provideRouter } from '@angular/router';
import { startLang } from './core/i18n/lang';
import { WorkspaceService } from './core/workspace';
import { routes } from './app.routes';

export const appConfig: ApplicationConfig = {
  providers: [
    provideBrowserGlobalErrorListeners(),
    provideRouter(routes),
    provideServiceWorker('ngsw-worker.js', { enabled: !isDevMode(), registrationStrategy: 'registerWhenStable:30000' }),
    provideAppInitializer(startLang),
    // The guard needs the stored workspace before the first navigation. If the database cannot open,
    // the app still starts and shows the landing page.
    provideAppInitializer(() =>
      inject(WorkspaceService)
        .restore()
        .catch((e: unknown) => console.error('No se pudo restaurar el espacio de trabajo', e)),
    ),
  ],
};
