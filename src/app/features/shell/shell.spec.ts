import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { StorageStatus } from '../../core/storage-status';
import { WorkspaceService } from '../../core/workspace';
import type { Workspace } from '../../data/models';
import { LiveService } from '../../sync/live/live-service';
import { SyncService } from '../../sync/sync-service';
import { BackupService } from '../backup/backup-service';
import { Shell } from './shell';

describe('Shell private-window gate', () => {
  const current = signal<Workspace | null>('real');
  const privateMode = signal(true);

  function render() {
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        { provide: WorkspaceService, useValue: { current, company: signal(null) } },
        { provide: StorageStatus, useValue: { privateMode } },
        { provide: BackupService, useValue: { needsBackup: signal(false), refresh: async () => undefined } },
        { provide: SyncService, useValue: {} },
        { provide: LiveService, useValue: {} },
      ],
    });
    const fixture = TestBed.createComponent(Shell);
    fixture.detectChanges();
    return { fixture, el: fixture.nativeElement as HTMLElement };
  }

  beforeEach(() => {
    sessionStorage.clear();
    current.set('real');
    privateMode.set(true);
  });

  it('blocks the real workspace with the notice, and the escape hatch dismisses it', () => {
    const { fixture, el } = render();
    expect(el.querySelector('.private-block')?.textContent).toContain(
      'Estás en una ventana privada: todo lo que cargues se borra al cerrarla.',
    );
    expect(el.querySelector('router-outlet')).toBeNull();
    const button = [...el.querySelectorAll('button')].find((b) => b.textContent?.includes('Continuar igual (entiendo el riesgo)'))!;
    button.click();
    fixture.detectChanges();
    expect(sessionStorage.getItem('fac.privateOk')).toBe('1');
    expect(el.querySelector('.private-block')).toBeNull();
    expect(el.querySelector('router-outlet')).not.toBeNull();
  });

  it('only shows a slim banner in the demo', () => {
    current.set('demo');
    const { el } = render();
    expect(el.querySelector('.private-banner')?.textContent).toContain('Ventana privada: la demo se borra al cerrarla.');
    expect(el.querySelector('.private-block')).toBeNull();
    expect(el.querySelector('router-outlet')).not.toBeNull();
  });

  it('shows nothing outside private mode', () => {
    privateMode.set(false);
    const { el } = render();
    expect(el.querySelector('.private-block')).toBeNull();
    expect(el.querySelector('.private-banner')).toBeNull();
  });

  it('keeps three direct children (chrome, main, debug slot) whatever banners render', () => {
    for (const [ws, priv] of [['real', false], ['demo', true], ['demo', false]] as const) {
      TestBed.resetTestingModule();
      current.set(ws);
      privateMode.set(priv);
      const { el } = render();
      expect([...el.children].map((c) => c.className || c.tagName.toLowerCase())).toEqual([
        'skip-link',
        'chrome',
        'main',
        'debug-slot',
      ]);
    }
  });
});
