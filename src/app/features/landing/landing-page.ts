import { Component, inject, signal } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { LangToggle } from '../../core/i18n/lang-toggle';
import { ThemeToggle } from '../../core/theme/theme-toggle';
import { tr } from '../../core/i18n/tr';
import { Workspace, WorkspaceService } from '../../core/workspace';

@Component({
  selector: 'app-landing-page',
  imports: [LangToggle, RouterLink, ThemeToggle],
  template: `
    <main class="landing">
      <div class="prefs">
        <app-lang-toggle />
        <app-theme-toggle />
      </div>
      <h1>Facturador</h1>
      <p class="lead">
        {{ tr('Un punto de venta que emite facturas electrónicas de AFIP desde tu navegador. Tus datos y tu clave quedan en este dispositivo.') }}
      </p>
      <p>{{ tr('Probá la demo con datos de ejemplo y un AFIP simulado, o usalo con tu propio CUIT y certificado.') }}</p>
      <div class="buttons">
        <button type="button" class="primary" [disabled]="busy()" (click)="start('demo', '/venta')">{{ tr('Probar la demo') }}</button>
        <button type="button" [disabled]="busy()" (click)="start('real', '/configuracion')">{{ tr('Usar con mi CUIT') }}</button>
      </div>
      @if (error(); as message) {
        <p class="error" role="alert">{{ message }}</p>
      }
      <p><a routerLink="/instalar">{{ tr('Cómo instalarlo en tu dispositivo') }}</a></p>
    </main>
  `,
  styleUrl: './landing-page.css',
})
export class LandingPage {
  protected readonly tr = tr;
  private readonly workspace = inject(WorkspaceService);
  private readonly router = inject(Router);
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);

  protected async start(w: Workspace, destination: string): Promise<void> {
    this.busy.set(true);
    this.error.set(null);
    try {
      await this.workspace.choose(w);
      await this.router.navigateByUrl(destination);
    } catch {
      this.error.set(tr('No se pudo abrir el espacio de trabajo. Recargá la página e intentá de nuevo.'));
    } finally {
      this.busy.set(false);
    }
  }
}
