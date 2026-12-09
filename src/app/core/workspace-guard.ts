import { inject } from '@angular/core';
import { CanActivateFn, Router } from '@angular/router';
import { WorkspaceService } from './workspace';

/** Sends the user to the landing page until a workspace has been chosen. */
export const workspaceGuard: CanActivateFn = () =>
  inject(WorkspaceService).current() !== null ? true : inject(Router).createUrlTree(['/']);
