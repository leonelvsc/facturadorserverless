import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { App } from './app';
import { routes } from './app.routes';

describe('App', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [App],
      providers: [provideRouter(routes)],
    }).compileComponents();
  });

  it('should create the app', () => {
    const fixture = TestBed.createComponent(App);
    expect(fixture.componentInstance).toBeTruthy();
  });

  it('guards every shell route except /instalar, and the wildcard redirects home', () => {
    const shell = routes.find((r) => r.children)!;
    const open = shell.children!.filter((r) => !r.canActivate).map((r) => r.path);
    const guarded = shell.children!.find((r) => r.canActivate)!.children!.map((r) => r.path);
    expect(open).toEqual(['instalar']);
    expect(guarded).toEqual(['venta', 'abiertas', 'comprobantes', 'productos', 'clientes', 'cierre', 'cajas', 'cajas/en-vivo', 'configuracion']);
    expect(routes.at(-1)).toMatchObject({ path: '**', redirectTo: '' });
  });
});
