import { Service, Signal, signal } from '@angular/core';

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

/** Captures `beforeinstallprompt` (Chromium) so the page can offer its own install button. */
@Service()
export class InstallPrompt {
  private readonly availableState = signal(false);
  readonly available: Signal<boolean> = this.availableState.asReadonly();
  private deferred: BeforeInstallPromptEvent | null = null;

  constructor() {
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      this.deferred = e as BeforeInstallPromptEvent;
      this.availableState.set(true);
    });
    window.addEventListener('appinstalled', () => {
      this.deferred = null;
      this.availableState.set(false);
    });
  }

  async prompt(): Promise<'accepted' | 'dismissed' | 'unavailable'> {
    const event = this.deferred;
    if (!event) return 'unavailable';
    // The event is single-use: drop it before awaiting the choice.
    this.deferred = null;
    this.availableState.set(false);
    await event.prompt();
    return (await event.userChoice).outcome;
  }
}
