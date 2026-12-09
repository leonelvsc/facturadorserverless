import { Routes } from '@angular/router';
import { workspaceGuard } from './core/workspace-guard';

export const routes: Routes = [
  {
    path: '',
    pathMatch: 'full',
    loadComponent: () => import('./features/landing/landing-page').then((m) => m.LandingPage),
  },
  {
    path: '',
    loadComponent: () => import('./features/shell/shell').then((m) => m.Shell),
    children: [
      // The platform tutorial must be readable before any workspace exists.
      { path: 'instalar', loadComponent: () => import('./features/install/install-page').then((m) => m.InstallPage) },
      {
        path: '',
        canActivate: [workspaceGuard],
        children: [
          { path: 'venta', loadComponent: () => import('./features/sale/sale-page').then((m) => m.SalePage) },
          { path: 'abiertas', loadComponent: () => import('./features/open-sales/open-sales-page').then((m) => m.OpenSalesPage) },
          { path: 'comprobantes', loadComponent: () => import('./features/history/history-page').then((m) => m.HistoryPage) },
          { path: 'productos', loadComponent: () => import('./features/products/products-page').then((m) => m.ProductsPage) },
          { path: 'clientes', loadComponent: () => import('./features/clients/clients-page').then((m) => m.ClientsPage) },
          { path: 'cierre', loadComponent: () => import('./features/caja/caja-page').then((m) => m.CajaPage) },
          { path: 'cajas', loadComponent: () => import('./features/sync/sync-page').then((m) => m.SyncPage) },
          // Linked from Cajas only (no entry of its own in the top bar, where "Cajas" stays current).
          {
            path: 'cajas/en-vivo',
            loadComponent: () => import('./features/sync/live-panel-page').then((m) => m.LivePanelPage),
          },
          {
            path: 'configuracion',
            loadComponent: () => import('./features/setup/setup-page').then((m) => m.SetupPage),
          },
        ],
      },
    ],
  },
  { path: '**', redirectTo: '' },
];
