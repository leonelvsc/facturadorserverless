import { NgTemplateOutlet } from '@angular/common';
import { Component, computed, inject } from '@angular/core';
import { RouterLink, RouterLinkActive } from '@angular/router';
import { LangToggle } from '../../core/i18n/lang-toggle';
import { ThemeToggle } from '../../core/theme/theme-toggle';
import { type Source, tr } from '../../core/i18n/tr';
import { WorkspaceService } from '../../core/workspace';
import { DebugUi } from '../debug/debug-ui';
import { PageActions } from './page-actions';

interface NavItem {
  path: string;
  label: Source;
}

const NAV: readonly NavItem[] = [
  { path: '/venta', label: 'Venta' },
  { path: '/abiertas', label: 'Ventas abiertas' },
  { path: '/comprobantes', label: 'Comprobantes' },
  { path: '/productos', label: 'Productos' },
  { path: '/clientes', label: 'Clientes' },
  { path: '/cierre', label: 'Caja@@efectivo' },
  { path: '/cajas', label: 'Cajas' },
  { path: '/configuracion', label: 'Configuración' },
  { path: '/instalar', label: 'Instalar' },
];

type Mode = 'demo' | 'homo' | 'prod';

@Component({
  selector: 'app-top-bar',
  imports: [LangToggle, NgTemplateOutlet, RouterLink, RouterLinkActive, ThemeToggle],
  templateUrl: './top-bar.html',
  styleUrl: './top-bar.css',
})
export class TopBar {
  protected readonly tr = tr;
  protected readonly debug = inject(DebugUi);
  protected readonly actions = inject(PageActions).template;
  protected readonly nav = NAV;
  private readonly workspace = inject(WorkspaceService);

  /**
   * Null while no workspace is chosen (e.g. on /instalar). The badge follows the company's environment: demo data
   * (environment 'demo') is never labelled Homologación, whatever workspace holds it.
   */
  protected readonly mode = computed<{ kind: Mode; label: string } | null>(() => {
    const current = this.workspace.current();
    if (!current) return null;
    const environment = this.workspace.company()?.environment;
    if (current === 'demo' || environment === 'demo') return { kind: 'demo', label: tr('Demo: AFIP simulado') };
    return environment === 'prod' ? { kind: 'prod', label: tr('Producción') } : { kind: 'homo', label: tr('Homologación') };
  });

  protected setDebug(on: boolean): void {
    this.debug.open.set(on);
  }
}
