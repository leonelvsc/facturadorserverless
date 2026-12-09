import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { Company, Workspace } from '../../data/models';
import { WorkspaceService } from '../../core/workspace';
import { DebugUi } from '../debug/debug-ui';
import { TopBar } from './top-bar';

@Component({ template: '' })
class Blank {}

describe('TopBar', () => {
  const current = signal<Workspace | null>('demo');
  const company = signal<Pick<Company, 'environment'> | null>(null);

  function render() {
    TestBed.configureTestingModule({
      providers: [provideRouter([]), { provide: WorkspaceService, useValue: { current, company } }],
    });
    const fixture = TestBed.createComponent(TopBar);
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  afterEach(() => localStorage.removeItem('fac.debug'));

  it('shows the exact badge for each mode', async () => {
    current.set('demo');
    const el = render();
    expect(el.querySelector('.badge')?.textContent?.trim()).toBe('Demo: AFIP simulado');
    current.set('real');
    company.set({ environment: 'homo' });
    TestBed.tick();
    expect(el.querySelector('.badge')?.textContent?.trim()).toBe('Homologación');
    company.set({ environment: 'prod' });
    TestBed.tick();
    expect(el.querySelector('.badge')?.textContent?.trim()).toBe('Producción');
    // I3: demo data in the real workspace is never labelled Homologación.
    company.set({ environment: 'demo' });
    TestBed.tick();
    expect(el.querySelector('.badge')?.textContent?.trim()).toBe('Demo: AFIP simulado');
    current.set(null);
    TestBed.tick();
    expect(el.querySelector('.badge')).toBeNull();
  });

  it('the top bar has no "Cajas en vivo" entry; on /cajas/en-vivo "Cajas" is current', async () => {
    current.set('real');
    company.set({ environment: 'homo' });
    TestBed.configureTestingModule({
      providers: [
        provideRouter([
          { path: 'cajas', component: Blank },
          { path: 'cajas/en-vivo', component: Blank },
          { path: 'cierre', component: Blank },
        ]),
        { provide: WorkspaceService, useValue: { current, company } },
      ],
    });
    const fixture = TestBed.createComponent(TopBar);
    await TestBed.inject(Router).navigateByUrl('/cajas/en-vivo');
    fixture.detectChanges();
    await fixture.whenStable();
    const el = fixture.nativeElement as HTMLElement;
    const links = [...el.querySelectorAll<HTMLAnchorElement>('#site-menu a')];
    expect(links.map((a) => a.textContent?.trim())).not.toContain('Cajas en vivo');
    expect(links.some((a) => a.getAttribute('href') === '/cajas/en-vivo')).toBe(false);
    const currentLinks = links.filter((a) => a.getAttribute('aria-current') === 'page');
    expect(currentLinks.map((a) => [a.textContent?.trim(), a.getAttribute('href'), a.classList.contains('current')])).toEqual([
      ['Cajas', '/cajas', true],
    ]);
  });

  it('lists the nine destinations and the Debug switch drives DebugUi and localStorage', () => {
    current.set('demo');
    const el = render();
    expect([...el.querySelectorAll('#site-menu a')].map((a) => a.textContent?.trim())).toEqual([
      'Venta', 'Ventas abiertas', 'Comprobantes', 'Productos', 'Clientes', 'Caja', 'Cajas', 'Configuración', 'Instalar',
    ]);
    expect(el.querySelector('#site-menu a[href="/cierre"]')?.textContent?.trim()).toBe('Caja');
    const sw = el.querySelector<HTMLInputElement>('input[role="switch"]')!;
    sw.click();
    expect(TestBed.inject(DebugUi).open()).toBe(true);
    TestBed.tick();
    expect(localStorage.getItem('fac.debug')).toBe('1');
  });
});
