import { execFile } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import {
  access,
  constants,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import type { ChromeSetup } from '@tippi/protocol';
import { z } from 'zod';
import type { Clock } from '../clock.js';
import { log } from '../log.js';

const PROGRESS_MS = 250;

/** Where Google's Chrome is on one system, and how a download of it is unpacked and checked. */
export interface ChromeSystem {
  /** Google's own download, always the newest version. */
  url: string;
  /** About how large the download is, and Chrome on disk. */
  expected: ChromeSetup['expected'];
  /** The program inside Chrome's folder. */
  executable: readonly string[];
  /** Where the user's own Chrome may be. */
  installed: readonly string[];
  /** What becomes of the download. */
  get: ChromeCopy | ChromeInstaller;
  version(app: string): Promise<string>;
  /** The managed policies set for Chrome, from every file that sets them. */
  policies(): Promise<Record<string, unknown>[]>;
}

/** A copy of Chrome that is tippi's alone, which tippi keeps up to date. */
export interface ChromeCopy {
  kind: 'copy';
  /** The name of the folder that holds Chrome in the copy. */
  app: string;
  /** Take the app out of the download, untouched, to `<into>/<app>`. */
  unpack(download: string, into: string): Promise<void>;
  /** Throws unless `app` is a whole Chrome from Google that can run here. */
  verify(app: string): Promise<void>;
}

/** Google's installer, after which Chrome is one of the user's own programs. */
export interface ChromeInstaller {
  kind: 'install';
  /** Checks that the download is Google's, and runs it. From then on it can't be cancelled. */
  install(download: string, signal: AbortSignal): Promise<void>;
}

export interface ChromeInstallDeps {
  /** Where downloaded copies live: `<dir>/<version>/<app>`. */
  dir: string;
  system: ChromeSystem;
  clock: Clock;
  onChange(setup: ChromeSetup): void;
  fetch?: typeof fetch;
}

/** Saved beside a downloaded copy: which of Google's downloads it came from. */
const Origin = z.object({ etag: z.string().nullable() });

/**
 * The Chrome agents browse with. The user's own Google Chrome comes first, run with tippi's own
 * profiles: Google keeps it up to date and nothing is downloaded. Without one, or when a policy
 * blocks automation in it, tippi downloads Google's once, keeps it untouched and checks it
 * daily, switching to a newer copy at the next browser restart. On Windows it runs Google's
 * installer instead, once, and only where no policy would block that Chrome too.
 */
export class ChromeInstall {
  readonly #fetch: typeof fetch;
  #download: { done: Promise<string>; abort: AbortController } | undefined;
  #setup: ChromeSetup;
  /** The copy browsers start with now; a newer one waits for their restart. */
  #inUse: string | undefined;
  /** Downloaded copies running browsers, by version, with how many: they aren't removed. */
  readonly #running = new Map<string, number>();

  constructor(private readonly deps: ChromeInstallDeps) {
    this.#fetch = deps.fetch ?? globalThis.fetch;
    this.#setup = {
      installs: deps.system.get.kind === 'install',
      expected: deps.system.expected,
      state: 'missing',
      source: null,
      version: null,
      diskBytes: null,
      received: 0,
      total: null,
      updateVersion: null,
      blocked: null,
      checkedAt: null,
    };
  }

  setup(): ChromeSetup {
    return this.#setup;
  }

  /** Look for Chrome again: on start, and before a browser starts. */
  async refresh(): Promise<ChromeSetup> {
    if (this.#download) return this.#setup;
    const installed = await this.#installed();
    // It holds for a Chrome that would be installed, too.
    const concerned = installed || this.deps.system.get.kind === 'install';
    const blocked = concerned ? await this.#blockedReason() : null;
    // One that can't say its version can't run either: agents need a copy of their own.
    const version = installed && (await this.deps.system.version(installed).catch(() => null));
    if (version && !blocked) {
      this.#update({
        state: 'ready',
        source: 'installed',
        version,
        diskBytes: null,
        updateVersion: null,
        blocked: null,
      });
      return this.#setup;
    }
    const copies = await this.#copies();
    const newest = copies.at(-1);
    if (!newest) {
      // A cancelled or failed download stays so, for its card's Retry.
      const { state } = this.#setup;
      const kept = state === 'cancelled' || state === 'failed' ? state : 'missing';
      this.#update({ state: kept, source: null, version: null, diskBytes: null, blocked });
      return this.#setup;
    }
    this.#update({
      state: 'ready',
      source: 'downloaded',
      version: newest,
      diskBytes: await diskBytes(join(this.deps.dir, newest)).catch(() => null),
      updateVersion: this.#inUse && this.#inUse !== newest ? newest : null,
      blocked,
    });
    return this.#setup;
  }

  /**
   * The Chrome a browser should start with, or undefined until one is downloaded. Starting with
   * it makes it the copy in use, and older downloaded copies no browser runs are removed. The
   * browser calls `release` once it closes.
   */
  async executable(): Promise<string | undefined> {
    const setup = await this.refresh();
    if (setup.blocked && this.deps.system.get.kind === 'install') {
      throw new ChromeUnusable(setup.blocked);
    }
    if (setup.state !== 'ready' || !setup.version) return undefined;
    if (setup.source === 'installed') {
      const installed = await this.#installed();
      return installed && join(installed, ...this.deps.system.executable);
    }
    this.#inUse = setup.version;
    this.#running.set(setup.version, (this.#running.get(setup.version) ?? 0) + 1);
    await this.#removeAllBut([setup.version, ...this.#running.keys()]);
    this.#update({ updateVersion: null });
    return this.#downloaded(setup.version);
  }

  /** A browser started with `executable` closed: an older copy goes once nothing runs it. */
  async release(executable: string): Promise<void> {
    const from = relative(this.deps.dir, executable);
    const version = from.split(sep)[0];
    const count = version && !from.startsWith('..') ? this.#running.get(version) : undefined;
    if (!version || count === undefined) return;
    if (count > 1) {
      this.#running.set(version, count - 1);
      return;
    }
    this.#running.delete(version);
    if (version !== this.#inUse) {
      await rm(join(this.deps.dir, version), { recursive: true, force: true });
    }
  }

  /** Download Chrome, or join the download already going. Resolves with its version. */
  download(): Promise<string> {
    if (this.#download) return this.#download.done;
    const { blocked } = this.#setup;
    // The policy holds for every Chrome the user has, so one more installed wouldn't help.
    if (blocked && this.deps.system.get.kind === 'install') {
      return Promise.reject(new ChromeUnusable(blocked));
    }
    const abort = new AbortController();
    const done = this.#fetchCopy(abort.signal, (state) => this.#update(state))
      .finally(() => {
        this.#download = undefined;
      })
      // Once no download is going, so the new copy is found.
      .then(async (version) => {
        await this.refresh();
        return version;
      });
    this.#download = { done, abort };
    return done;
  }

  /** On start: a download the engine didn't live to finish, or couldn't remove. */
  async removeLeftovers(): Promise<void> {
    for (const entry of await readdir(this.deps.dir).catch(() => [])) {
      if (!entry.startsWith('.download-')) continue;
      await rm(join(this.deps.dir, entry), { recursive: true, force: true }).catch(
        (error: unknown) => log.warn('browser.download_not_removed', { error: String(error) }),
      );
    }
  }

  /** Stop the download; nothing is kept. */
  cancel(): void {
    this.#download?.abort.abort(new ChromeCancelled());
  }

  /**
   * Once a day: a downloaded copy is replaced when Google's download changed. The new copy is used
   * from the next browser restart. The user's own Chrome is Google's to update.
   */
  async checkForUpdate(): Promise<void> {
    const setup = await this.refresh();
    if (setup.source !== 'downloaded' || !setup.version || this.#download) return;
    const head = await this.#fetch(this.deps.system.url, { method: 'HEAD' });
    this.#update({ checkedAt: this.deps.clock.now() });
    const known = await this.#origin(setup.version);
    if (!head.ok || head.headers.get('etag') === known.etag) return;
    const abort = new AbortController();
    // Quietly: a failed update leaves the working copy as it was.
    const done = this.#fetchCopy(abort.signal, () => undefined).finally(() => {
      this.#download = undefined;
    });
    this.#download = { done, abort };
    await done.catch((error: unknown) =>
      log.warn('browser.update_failed', { error: String(error) }),
    );
    await this.refresh();
  }

  async #fetchCopy(
    signal: AbortSignal,
    report: (change: Partial<ChromeSetup>) => void,
  ): Promise<string> {
    report({ state: 'downloading', received: 0, total: null });
    const { system } = this.deps;
    const { get } = system;
    await mkdir(this.deps.dir, { recursive: true });
    const work = await mkdtemp(join(this.deps.dir, '.download-'));
    try {
      const download = join(work, 'download');
      const etag = await this.#save(download, signal, report);
      if (get.kind === 'install') {
        await get.install(download, signal);
        const installed = await this.#installed();
        if (!installed) throw new Error('Chrome was not installed');
        return await system.version(installed);
      }
      await get.unpack(download, work);
      const app = join(work, get.app);
      await get.verify(app);
      const version = await system.version(app);
      // Cancelled while it was copied or checked: nothing is kept.
      signal.throwIfAborted();
      const target = join(this.deps.dir, version);
      if (await exists(join(target, get.app, ...system.executable))) {
        // The same version again: the copy there may be running, so it stays as it is.
        await writeFile(join(target, 'origin.json'), JSON.stringify({ etag }));
        return version;
      }
      await rm(target, { recursive: true, force: true });
      await mkdir(target);
      await rename(app, join(target, get.app));
      await writeFile(join(target, 'origin.json'), JSON.stringify({ etag }));
      return version;
    } catch (error) {
      const cancelled = signal.aborted;
      if (!cancelled) {
        log.warn('browser.download_failed', { error: String(error), code: causeCode(error) });
      }
      report({ state: cancelled ? 'cancelled' : 'failed', ...(cancelled ? { received: 0 } : {}) });
      if (cancelled) throw new ChromeCancelled();
      throw error instanceof ChromeUnusable ? error : new ChromeDownloadError(error);
    } finally {
      // Windows may still hold the installer. What stays goes at the next start.
      await rm(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(
        (error: unknown) => log.warn('browser.download_not_removed', { error: String(error) }),
      );
    }
  }

  async #save(
    file: string,
    signal: AbortSignal,
    report: (change: Partial<ChromeSetup>) => void,
  ): Promise<string | null> {
    const response = await this.#fetch(this.deps.system.url, { signal });
    if (!response.ok || !response.body) throw new Error(`Google answered ${response.status}`);
    const length = Number(response.headers.get('content-length'));
    const total = length > 0 ? length : null;
    let received = 0;
    let reported = 0;
    report({ received, total });
    const clock = this.deps.clock;
    await pipeline(
      Readable.fromWeb(response.body),
      new Transform({
        transform(chunk: Buffer, _encoding, done) {
          received += chunk.length;
          if (clock.now() - reported >= PROGRESS_MS) {
            reported = clock.now();
            report({ received });
          }
          done(null, chunk);
        },
      }),
      createWriteStream(file),
      { signal },
    );
    report({ received });
    return response.headers.get('etag');
  }

  /** The program in a downloaded copy. */
  #downloaded(version: string): string {
    const { get, executable } = this.deps.system;
    return join(this.deps.dir, version, get.kind === 'copy' ? get.app : '', ...executable);
  }

  async #installed(): Promise<string | undefined> {
    for (const app of this.deps.system.installed) {
      try {
        await access(join(app, ...this.deps.system.executable), constants.X_OK);
        return app;
      } catch {
        // Not there: try the next place.
      }
    }
    return undefined;
  }

  /** Chrome 136 and later refuse automation only in the default profile; a policy can refuse it in all. */
  async #blockedReason(): Promise<string | null> {
    const policies = await this.deps.system.policies().catch(() => []);
    const blocked = policies.some((policy) => policy.RemoteDebuggingAllowed === false);
    return blocked ? 'Your organization’s Chrome policy blocks agents in your own Chrome.' : null;
  }

  /** Downloaded copies' versions, oldest first. */
  async #copies(): Promise<string[]> {
    if (this.deps.system.get.kind !== 'copy') return [];
    const entries = await readdir(this.deps.dir).catch(() => []);
    const versions = entries.filter((entry) => /^\d+(\.\d+)+$/.test(entry));
    const present = await Promise.all(
      versions.map(async (version) => {
        try {
          await access(this.#downloaded(version), constants.X_OK);
          return version;
        } catch {
          return undefined;
        }
      }),
    );
    return present.filter((version) => version !== undefined).sort(compareVersions);
  }

  async #origin(version: string): Promise<z.infer<typeof Origin>> {
    try {
      return Origin.parse(
        JSON.parse(await readFile(join(this.deps.dir, version, 'origin.json'), 'utf8')),
      );
    } catch {
      return { etag: null };
    }
  }

  /** Each downloaded copy takes hundreds of MB: older ones go once no browser runs them. */
  async #removeAllBut(keep: readonly string[]): Promise<void> {
    for (const entry of await readdir(this.deps.dir).catch(() => [])) {
      if (!keep.includes(entry) && !entry.startsWith('.download-')) {
        await rm(join(this.deps.dir, entry), { recursive: true, force: true });
      }
    }
  }

  #update(change: Partial<ChromeSetup>): void {
    const next = { ...this.#setup, ...change };
    if (JSON.stringify(next) === JSON.stringify(this.#setup)) return;
    this.#setup = next;
    this.deps.onChange(next);
  }
}

export class ChromeCancelled extends Error {
  constructor() {
    super('The Chrome download was cancelled');
    this.name = 'ChromeCancelled';
  }
}

export class ChromeDownloadError extends Error {
  constructor(cause: unknown) {
    super('Chrome couldn’t be downloaded. Check the connection and try again.', { cause });
    this.name = 'ChromeDownloadError';
  }
}

/** Chrome was downloaded but can't run here. The message says what the user can do. */
export class ChromeUnusable extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
    this.name = 'ChromeUnusable';
  }
}

export function compareVersions(a: string, b: string): number {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/** Why, as a code: an installer's exit code, or the system's. Its message could name the user. */
function causeCode(error: unknown): string | undefined {
  const cause = error instanceof Error ? error.cause : undefined;
  return cause instanceof Error && 'code' in cause ? String(cause.code) : undefined;
}

async function diskBytes(path: string): Promise<number> {
  const { stdout } = await promisify(execFile)('du', ['-sk', path]);
  return Number(stdout.split('\t')[0]) * 1024;
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}
