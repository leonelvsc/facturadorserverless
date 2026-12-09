import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, UrlTree, provideRouter } from '@angular/router';
import { Workspace } from '../data/models';
import { WorkspaceService } from './workspace';
import { workspaceGuard } from './workspace-guard';

describe('workspaceGuard', () => {
  const current = signal<Workspace | null>(null);

  function run(): unknown {
    return TestBed.runInInjectionContext(() => workspaceGuard({} as never, {} as never));
  }

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideRouter([]), { provide: WorkspaceService, useValue: { current } }],
    });
  });

  it('redirects to the landing page without a workspace', () => {
    current.set(null);
    const result = run();
    expect(result).toBeInstanceOf(UrlTree);
    expect(TestBed.inject(Router).serializeUrl(result as UrlTree)).toBe('/');
  });

  it('lets the navigation through once a workspace is chosen', () => {
    current.set('demo');
    expect(run()).toBe(true);
  });
});
