import { DestroyRef, Directive, Service, TemplateRef, inject, signal } from '@angular/core';

/** Where pages put the buttons that live in the top bar. */
@Service()
export class PageActions {
  readonly template = signal<TemplateRef<unknown> | null>(null);
}

/** `<ng-template appPageActions>…</ng-template>` renders its content in the top bar while the page is alive. */
@Directive({ selector: 'ng-template[appPageActions]' })
export class PageActionsContent {
  private readonly actions = inject(PageActions);
  private readonly template = inject<TemplateRef<unknown>>(TemplateRef);

  constructor() {
    this.actions.template.set(this.template);
    inject(DestroyRef).onDestroy(() => {
      if (this.actions.template() === this.template) this.actions.template.set(null);
    });
  }
}
