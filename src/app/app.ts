import { Component, inject } from '@angular/core';
import { RouterOutlet } from '@angular/router';
import { InstallPrompt } from './core/install-prompt';
import { StorageStatus } from './core/storage-status';

@Component({
  imports: [RouterOutlet],
  selector: 'app-root',
  styleUrl: './app.css',
  templateUrl: './app.html',
})
export class App {
  constructor() {
    // Created now so `beforeinstallprompt`, which fires once and early, is not missed by /instalar.
    inject(InstallPrompt);
    // The app initializer already restored the workspace. Chromium and Safari grant persistence without a prompt.
    void inject(StorageStatus).requestPersistenceIfSilent();
  }
}
