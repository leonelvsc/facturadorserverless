import { Service, Signal, inject, signal } from '@angular/core';
import { Database } from '../data/database';
import { migrate } from '../data/migrations';
import type { Company, Workspace } from '../data/models';
import { CompanyRepo } from '../data/repos/company-repo';
import { SecretRepo } from '../data/repos/secret-repo';
import { SettingsRepo } from '../data/repos/settings-repo';
import { PV_PENDING_SETTING } from '../data/repos/sync-settings';
import { seedDemo } from '../data/seed-demo';
import { DEBUG_RECORDER } from './debug-recorder-token';
import { DEMO_WORKSPACE_KEY, ensureDemoIdentity } from './demo-identity';
import { KEY_STORE } from './key-store-token';

export type { Workspace } from '../data/models';

const STORAGE_KEY = 'fac.workspace';

function isWorkspace(v: string | null): v is Workspace {
  return v === 'demo' || v === 'real';
}

/** The active workspace (`demo` or `real`), its database and its company. */
@Service()
export class WorkspaceService {
  private readonly db = inject(Database);
  private readonly keyStore = inject(KEY_STORE);
  private readonly recorder = inject(DEBUG_RECORDER);

  private readonly currentState = signal<Workspace | null>(null);
  private readonly companyState = signal<Company | null>(null);
  private readonly readyState = signal(false);
  private readonly puntoVentaPendingState = signal(false);
  readonly current: Signal<Workspace | null> = this.currentState.asReadonly();
  readonly company: Signal<Company | null> = this.companyState.asReadonly();
  /**
   * A pairing left this register's punto de venta to choose (PV_PENDING_SETTING): the company's punto de venta is the
   * form's placeholder 1, which nothing may invoice with, show or announce until the cashier chooses one.
   */
  readonly puntoVentaPending: Signal<boolean> = this.puntoVentaPendingState.asReadonly();
  /** True once restore() has finished, whether or not a workspace was stored. */
  readonly ready: Signal<boolean> = this.readyState.asReadonly();

  /** Reopens the workspace stored in localStorage, if any. */
  async restore(): Promise<void> {
    try {
      const stored = localStorage.getItem(STORAGE_KEY);
      if (isWorkspace(stored)) await this.activate(stored);
    } finally {
      this.readyState.set(true);
    }
  }

  async choose(w: Workspace): Promise<void> {
    await this.activate(w);
    localStorage.setItem(STORAGE_KEY, w);
  }

  /** Reads the company again, with whether its punto de venta is still a pairing's placeholder. */
  async refreshCompany(): Promise<void> {
    const [company, pending] = await Promise.all([
      new CompanyRepo(this.db).get(),
      new SettingsRepo(this.db).get<unknown>(PV_PENDING_SETTING),
    ]);
    this.companyState.set(company);
    this.puntoVentaPendingState.set(pending !== null);
  }

  /** Wipes the demo database, restores the seed and generates a fresh demo identity. */
  async resetDemo(): Promise<void> {
    if (this.currentState() !== 'demo') return;
    await this.db.exec('drop schema public cascade; create schema public;');
    await this.keyStore.delete(DEMO_WORKSPACE_KEY);
    await this.prepare('demo');
    await this.refreshCompany();
  }

  private async activate(w: Workspace): Promise<void> {
    this.currentState.set(null);
    this.companyState.set(null);
    this.puntoVentaPendingState.set(false);
    // The previous workspace's AFIP exchanges (a real token and sign among them) must not be shown in this one.
    this.recorder.clear();
    await this.db.open(w); // runs the migrations
    await this.prepare(w);
    await this.refreshCompany();
    this.currentState.set(w);
  }

  private async prepare(w: Workspace): Promise<void> {
    if (w !== 'demo') return;
    await migrate(this.db);
    await seedDemo(this.db);
    await ensureDemoIdentity(this.keyStore, new SecretRepo(this.db));
  }
}
