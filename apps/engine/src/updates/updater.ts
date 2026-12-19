import type { KeyObject } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  Build,
  ForcedReason,
  type PendingUpdate,
  type ShellLine,
  type UpdateLine,
  type UpdateManifest,
  UpdateMode,
  type UpdateState,
  type UpdateStatus,
} from '@tippi/protocol';
import { z } from 'zod';
import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';
import { parseJson } from '../db/json.js';
import type { EngineEvents } from '../events.js';
import { log } from '../log.js';
import type { StepGate } from '../tasks/step-gate.js';
import { type EngineFolders, fetchManifest } from './feed.js';

const SETTING = 'updates';
const Saved = z.object({
  install: UpdateMode,
  /** The build the user last saw the Updated banner for, or was running when tippi first ran. */
  seenBuild: Build,
  checkedAt: z.number().int().nullable(),
  /** Written as a forced update installs, so the banner after the restart can say why. */
  installing: z.object({ build: Build, forced: ForcedReason.nullable() }).nullable(),
});
type Saved = z.infer<typeof Saved>;

const RELEASES_URL = 'https://github.com/tippi-hq/tippi/releases/tag/';
/** Check on launch and once a day; the hourly tick catches a Mac that slept through the day. */
const CHECK_EVERY_MS = 24 * 60 * 60_000;
const TICK_MS = 60 * 60_000;
/** More builds behind than this, and the app is too old for the cloud and relay. */
const BEHIND_LIMIT = 30;
/** How long new steps are held back while the running ones finish, before trying again later. */
const DRAIN_MS = 30_000;
const RETRY_SAFE_POINT_MS = 60_000;
/** If the app has not restarted the engine by then, carry on and let the user try again. */
const RESTART_TIMEOUT_MS = 120_000;

export interface UpdaterDeps {
  db: Db;
  clock: Clock;
  events: EngineEvents;
  tenantId: string;
  release: { version: string; build: number; shellBuild: number | undefined };
  feedUrl: string | undefined;
  folders: EngineFolders;
  key: KeyObject;
  fetch: typeof fetch;
  gate: StepGate;
}

/**
 * Keeps tippi up to date. The engine, web UI and roles update on their own: the new build is
 * downloaded and verified, then the Mac app swaps engines at a safe point. When a build needs a
 * newer app, Sparkle (driven through the app) replaces the whole app and restarts it.
 */
export class Updater {
  #state: UpdateState = { kind: 'idle' };
  #saved: Saved | undefined;
  #send: ((line: UpdateLine) => void) | undefined;
  #timer: NodeJS.Timeout | undefined;
  /** Sparkle has the new app downloaded and unpacked. */
  #appReady = false;
  /** The user asked for an app update that was still downloading. */
  #installAsked = false;
  /** The update that needs a new app, while Sparkle looks for, fetches and unpacks it. */
  #pendingApp: PendingUpdate | undefined;
  #menu = '';
  readonly #stopped = new AbortController();

  constructor(private readonly deps: UpdaterDeps) {}

  /** Whether this engine can update: it runs in the Mac app, from a release, with a feed. */
  get enabled(): boolean {
    const { feedUrl, release } = this.deps;
    return (
      this.#send !== undefined &&
      feedUrl !== undefined &&
      release.shellBuild !== undefined &&
      release.build > 0
    );
  }

  /** Start updating through the Mac app, which gets `send`'s lines on stdout. */
  async start(send: (line: UpdateLine) => void): Promise<void> {
    this.#send = send;
    const { folders, release } = this.deps;
    const failed = (await folders.list()).filter(
      (each) => each.failed && each.build > release.build,
    );
    if (failed.length) {
      const build = Math.max(...failed.map((each) => each.build));
      log.warn('updates.rolled_back', { build, running: release.build });
      this.#state = { kind: 'rolled-back', build };
    }
    await folders.prune(release.build);
    await this.#publish();
    if (!this.enabled) return;
    void this.check();
    this.#timer = setInterval(() => {
      const checkedAt = this.#saved?.checkedAt ?? 0;
      if (this.deps.clock.now() - checkedAt >= CHECK_EVERY_MS) void this.check();
    }, TICK_MS);
    this.#timer.unref();
  }

  stop(): void {
    clearInterval(this.#timer);
    this.#stopped.abort();
  }

  async status(): Promise<UpdateStatus> {
    const saved = await this.#settings();
    const { version, build } = this.deps.release;
    return {
      version,
      build,
      enabled: this.enabled,
      install: saved.install,
      checkedAt: saved.checkedAt,
      notesUrl: notesUrl(version),
      state: this.#state,
      updated:
        saved.seenBuild < build
          ? {
              from: saved.seenBuild,
              to: build,
              notesUrl: notesUrl(version),
              forced: saved.installing?.build === build ? saved.installing.forced : null,
            }
          : null,
    };
  }

  async setInstall(install: UpdateMode): Promise<void> {
    await this.#save({ install });
    await this.#publish();
    if (install === 'auto' && this.#state.kind === 'ready') await this.install();
  }

  /** The user has seen the Updated banner. */
  async dismiss(): Promise<void> {
    await this.#save({ seenBuild: this.deps.release.build, installing: null });
    await this.#publish();
  }

  /**
   * Look for a newer build, and get it ready. `byUser` is Check for updates or Try again: only
   * then is a build the app could not start downloaded again, so a bad build never loops.
   */
  async check(byUser = false): Promise<void> {
    const { feedUrl, key, fetch, release, folders } = this.deps;
    const busy = ['checking', 'downloading', 'waiting', 'installing'].includes(this.#state.kind);
    if (!this.enabled || feedUrl === undefined || busy) return;
    if (byUser && this.#state.kind === 'rolled-back') await folders.remove(this.#state.build);
    await this.#set({ kind: 'checking' });
    let manifest: UpdateManifest;
    try {
      manifest = await fetchManifest(feedUrl, key, fetch);
    } catch (error) {
      log.warn('updates.check_failed', {
        reason: error instanceof Error ? error.message : 'unknown',
      });
      await this.#set({ kind: 'check-failed' });
      return;
    }
    await this.#save({ checkedAt: this.deps.clock.now() });
    if (manifest.build <= release.build) {
      await this.#set({ kind: 'idle' });
      return;
    }
    const staged = await folders.list();
    if (staged.some((each) => each.build === manifest.build && each.failed)) {
      await this.#set({ kind: 'rolled-back', build: manifest.build });
      return;
    }
    const update = pending(manifest, release);
    log.info('updates.found', { build: update.build, restart: update.restart });
    if (update.restart) {
      // Sparkle finds the app in its own feed and reports back on stdin.
      this.#appReady = false;
      this.#installAsked = false;
      this.#pendingApp = update;
      this.#tell({ event: 'update', action: 'check-app' });
      return;
    }
    if (!staged.some((each) => each.build === update.build)) {
      await this.#set({ kind: 'downloading', update, progress: 0 });
      try {
        await folders.stage(feedUrl, manifest, fetch, (progress) => {
          void this.#set({ kind: 'downloading', update, progress });
        });
      } catch (error) {
        log.warn('updates.download_failed', {
          build: update.build,
          reason: error instanceof Error ? error.message : 'unknown',
        });
        await this.#set({ kind: 'download-failed', update });
        return;
      }
    }
    await this.#set({ kind: 'ready', update });
    if (await this.#installsItself(update)) await this.install();
  }

  /** The user's go-ahead: install the ready update at the next safe point. Returns at once. */
  async install(): Promise<void> {
    if (this.#state.kind !== 'ready') return;
    const { update } = this.#state;
    if (update.restart && !this.#appReady) {
      this.#installAsked = true;
      await this.#set({ kind: 'downloading', update, progress: null });
      this.#tell({ event: 'update', action: 'download-app' });
      return;
    }
    this.#startInstall(update);
  }

  /** A line from the Mac app on stdin. */
  async fromShell(line: Exclude<ShellLine, { event: 'keychain' }>): Promise<void> {
    if (line.event === 'install-update') return this.install();
    const update = this.#pendingApp;
    if (!update) return;
    const { state } = line;
    switch (state.kind) {
      case 'found':
        await this.#set({ kind: 'ready', update });
        if (await this.#installsItself(update)) {
          await this.#set({ kind: 'downloading', update, progress: null });
          this.#tell({ event: 'update', action: 'download-app' });
        }
        return;
      case 'none':
        // The app feed lags the engine's: try again at the next check.
        if (this.#state.kind === 'checking') await this.#set({ kind: 'idle' });
        return;
      case 'downloading':
        await this.#set({ kind: 'downloading', update, progress: state.progress });
        return;
      case 'failed':
        await this.#set({ kind: 'download-failed', update });
        return;
      case 'ready':
        this.#appReady = true;
        if (update.forced || this.#installAsked) {
          this.#startInstall(update);
        } else {
          // Automatically: Sparkle installs it when tippi next quits, or now if the user asks.
          await this.#set({ kind: 'ready', update });
        }
        return;
    }
  }

  async #installsItself(update: PendingUpdate): Promise<boolean> {
    return update.forced !== null || (await this.#settings()).install === 'auto';
  }

  /** Waiting for a safe point can take a while: nothing that asked for it waits along. */
  #startInstall(update: PendingUpdate): void {
    this.#installAtSafePoint(update).catch((error: unknown) => {
      log.error('updates.install_failed', error, { build: update.build });
      void this.#set({ kind: 'ready', update });
    });
  }

  async #installAtSafePoint(update: PendingUpdate): Promise<void> {
    const { gate } = this.deps;
    for (;;) {
      await this.#set({ kind: 'waiting', update, busy: gate.running });
      gate.close();
      if (await gate.drained(DRAIN_MS)) break;
      // The update was dropped meanwhile, such as Sparkle failing: that state reopened the gate.
      if (this.#state.kind !== 'waiting') return;
      gate.open();
      log.info('updates.waiting', { build: update.build, busy: gate.running });
      await this.#set({ kind: 'waiting', update, busy: gate.running });
      try {
        await sleep(RETRY_SAFE_POINT_MS, undefined, { signal: this.#stopped.signal });
      } catch {
        return; // Stopped while waiting: the next start finds the update again.
      }
      if (this.#state.kind !== 'waiting') return;
    }
    if (this.#state.kind !== 'waiting') return;
    await this.#save({ installing: { build: update.build, forced: update.forced } });
    await this.#set({ kind: 'installing', update });
    log.info('updates.installing', { build: update.build, restart: update.restart });
    this.#tell({ event: 'update', action: update.restart ? 'install-app' : 'restart-engine' });
    // The app stops this engine now. If it doesn't, let work go on and the user try again.
    setTimeout(() => {
      if (this.#stopped.signal.aborted || this.#state.kind !== 'installing') return;
      log.warn('updates.restart_timed_out', { build: update.build });
      void this.#set({ kind: 'ready', update });
    }, RESTART_TIMEOUT_MS).unref();
  }

  #tell(line: UpdateLine): void {
    this.#send?.(line);
  }

  async #set(state: UpdateState): Promise<void> {
    this.#state = state;
    // Steps are held back only on the way to a restart; any other state lets agents carry on.
    if (state.kind !== 'waiting' && state.kind !== 'installing') this.deps.gate.open();
    await this.#publish();
  }

  async #publish(): Promise<void> {
    const status = await this.status();
    this.deps.events.emit({ tenantId: this.deps.tenantId, event: { type: 'updates', status } });
    // The menu bar offers an update only when it waits for the user.
    const { state } = status;
    const ready = state.kind === 'ready' && status.install === 'ask' ? state.update : null;
    const line: UpdateLine = {
      event: 'update-ready',
      update: ready && { build: ready.build, notesUrl: ready.notesUrl },
    };
    const key = JSON.stringify(line);
    if (key === this.#menu) return;
    this.#menu = key;
    this.#tell(line);
  }

  async #settings(): Promise<Saved> {
    if (this.#saved) return this.#saved;
    const { db, tenantId, release } = this.deps;
    const row = await db.kysely
      .selectFrom('settings')
      .select('value')
      .where('tenant_id', '=', tenantId)
      .where('key', '=', SETTING)
      .executeTakeFirst();
    if (row) {
      this.#saved = parseJson(Saved, row.value, 'settings.updates');
      return this.#saved;
    }
    // A new install starts on ask first, with nothing to announce.
    this.#saved = { install: 'ask', seenBuild: release.build, checkedAt: null, installing: null };
    await this.#save({});
    return this.#saved;
  }

  async #save(change: Partial<Saved>): Promise<void> {
    const saved = { ...(await this.#settings()), ...change };
    this.#saved = saved;
    const value = JSON.stringify(saved);
    const now = this.deps.clock.now();
    await this.deps.db.kysely
      .insertInto('settings')
      .values({ tenant_id: this.deps.tenantId, key: SETTING, value, updated_at: now })
      .onConflict((conflict) =>
        conflict.columns(['tenant_id', 'key']).doUpdateSet({ value, updated_at: now }),
      )
      .execute();
  }
}

/** The newest build as an update for this one, and whether it installs without asking. */
export function pending(
  manifest: UpdateManifest,
  release: { build: number; shellBuild: number | undefined },
): PendingUpdate {
  const urgent = manifest.urgent.filter((each) => each.build > release.build).at(-1);
  const behind = manifest.build - release.build;
  return {
    build: manifest.build,
    version: manifest.version,
    notesUrl: manifest.notesUrl,
    restart: manifest.shell.build > (release.shellBuild ?? 0),
    forced: urgent
      ? { kind: 'urgent', reason: urgent.reason }
      : behind > BEHIND_LIMIT
        ? { kind: 'behind', builds: behind }
        : null,
  };
}

function notesUrl(version: string): string {
  return `${RELEASES_URL}v${version}`;
}
