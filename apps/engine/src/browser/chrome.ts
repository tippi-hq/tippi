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

const run = promisify(execFile);

/** Google's own DMG: universal only. Thinning it would break Google's signature, so it stays whole. */
export const CHROME_DMG = 'https://dl.google.com/chrome/mac/universal/stable/GGRO/googlechrome.dmg';
const APP = 'Google Chrome.app';
const EXECUTABLE = ['Contents', 'MacOS', 'Google Chrome'];
/** Google LLC's Apple team: a download signed by anyone else is not Chrome. */
const GOOGLE_TEAM = 'EQHXZ8M8AV';
const BUNDLE_ID = 'com.google.Chrome';
const PROGRESS_MS = 250;

/** The Mac work an install needs, apart so tests can stand in for it. */
export interface MacTools {
  /** Mount the disk image read-only and copy the app out of it, untouched. */
  copyFromImage(image: string, app: string, into: string): Promise<void>;
  /** Throws unless `app` is intact and signed by Google. */
  verify(app: string): Promise<void>;
  version(app: string): Promise<string>;
  diskBytes(path: string): Promise<number>;
  /** The managed policies set for Chrome, as JSON, from every file that sets them. */
  policies(): Promise<Record<string, unknown>[]>;
}

export interface ChromeInstallDeps {
  /** Where downloaded copies live: `<dir>/<version>/Google Chrome.app`. */
  dir: string;
  /** Where the Mac's own Chrome may be: /Applications and ~/Applications. */
  installed: readonly string[];
  clock: Clock;
  onChange(setup: ChromeSetup): void;
  fetch?: typeof fetch;
  mac?: MacTools;
}

/** Saved beside a downloaded copy: which build of Google's DMG it came from. */
const Origin = z.object({ etag: z.string().nullable() });

/**
 * The Chrome agents browse with. The Mac's own Google Chrome comes first, run with tippi's own
 * profiles: Google keeps it up to date and nothing is downloaded. Without one, or when a policy
 * blocks automation in it, tippi downloads Google's DMG once, keeps it untouched and checks it
 * daily, switching to a newer copy at the next browser restart.
 */
export class ChromeInstall {
  readonly #fetch: typeof fetch;
  readonly #mac: MacTools;
  #download: { done: Promise<string>; abort: AbortController } | undefined;
  #setup: ChromeSetup = {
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
  /** The copy browsers start with now; a newer one waits for their restart. */
  #inUse: string | undefined;
  /** Downloaded copies running browsers, by version, with how many: they aren't removed. */
  readonly #running = new Map<string, number>();

  constructor(private readonly deps: ChromeInstallDeps) {
    this.#fetch = deps.fetch ?? globalThis.fetch;
    this.#mac = deps.mac ?? macTools;
  }

  setup(): ChromeSetup {
    return this.#setup;
  }

  /** Look for Chrome again: on start, and before a browser starts. */
  async refresh(): Promise<ChromeSetup> {
    if (this.#download) return this.#setup;
    const installed = await this.#installed();
    const blocked = installed ? await this.#blockedReason() : null;
    if (installed && !blocked) {
      this.#update({
        state: 'ready',
        source: 'installed',
        version: await this.#mac.version(installed).catch(() => null),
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
    const app = join(this.deps.dir, newest, APP);
    this.#update({
      state: 'ready',
      source: 'downloaded',
      version: newest,
      diskBytes: await this.#mac.diskBytes(app).catch(() => null),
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
    if (setup.state !== 'ready' || !setup.version) return undefined;
    if (setup.source === 'installed') {
      const installed = await this.#installed();
      return installed && join(installed, ...EXECUTABLE);
    }
    this.#inUse = setup.version;
    this.#running.set(setup.version, (this.#running.get(setup.version) ?? 0) + 1);
    await this.#removeAllBut([setup.version, ...this.#running.keys()]);
    this.#update({ updateVersion: null });
    return join(this.deps.dir, setup.version, APP, ...EXECUTABLE);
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

  /** Download Chrome, or join the download already going. Resolves with the copy's version. */
  download(): Promise<string> {
    if (this.#download) return this.#download.done;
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

  /** Stop the download; nothing is kept. */
  cancel(): void {
    this.#download?.abort.abort(new ChromeCancelled());
  }

  /**
   * Once a day: a downloaded copy is replaced when Google's DMG changed. The new copy is used
   * from the next browser restart. The Mac's own Chrome is Google's to update.
   */
  async checkForUpdate(): Promise<void> {
    const setup = await this.refresh();
    if (setup.source !== 'downloaded' || !setup.version || this.#download) return;
    const head = await this.#fetch(CHROME_DMG, { method: 'HEAD' });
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
    await mkdir(this.deps.dir, { recursive: true });
    const work = await mkdtemp(join(this.deps.dir, '.download-'));
    try {
      const image = join(work, 'googlechrome.dmg');
      const etag = await this.#save(image, signal, report);
      await this.#mac.copyFromImage(image, APP, work);
      const app = join(work, APP);
      await this.#mac.verify(app);
      const version = await this.#mac.version(app);
      // Cancelled while it was copied or checked: nothing is kept.
      signal.throwIfAborted();
      const target = join(this.deps.dir, version);
      if (await exists(join(target, APP, ...EXECUTABLE))) {
        // The same version again: the copy there may be running, so it stays as it is.
        await writeFile(join(target, 'origin.json'), JSON.stringify({ etag }));
        return version;
      }
      await rm(target, { recursive: true, force: true });
      await mkdir(target);
      await rename(app, join(target, APP));
      await writeFile(join(target, 'origin.json'), JSON.stringify({ etag }));
      return version;
    } catch (error) {
      const cancelled = signal.aborted;
      if (!cancelled) log.warn('browser.download_failed', { error: String(error) });
      report({ state: cancelled ? 'cancelled' : 'failed', ...(cancelled ? { received: 0 } : {}) });
      throw cancelled ? new ChromeCancelled() : new ChromeDownloadError(error);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }

  async #save(
    image: string,
    signal: AbortSignal,
    report: (change: Partial<ChromeSetup>) => void,
  ): Promise<string | null> {
    const response = await this.#fetch(CHROME_DMG, { signal });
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
      createWriteStream(image),
      { signal },
    );
    report({ received });
    return response.headers.get('etag');
  }

  async #installed(): Promise<string | undefined> {
    for (const app of this.deps.installed) {
      try {
        await access(join(app, ...EXECUTABLE), constants.X_OK);
        return app;
      } catch {
        // Not there: try the next place.
      }
    }
    return undefined;
  }

  /** Chrome 136 and later refuse automation only in the default profile; a policy can refuse it in all. */
  async #blockedReason(): Promise<string | null> {
    const policies = await this.#mac.policies().catch(() => []);
    const blocked = policies.some((policy) => policy.RemoteDebuggingAllowed === false);
    return blocked ? 'Your organization’s Chrome policy blocks agents in your own Chrome.' : null;
  }

  /** Downloaded copies' versions, oldest first. */
  async #copies(): Promise<string[]> {
    const entries = await readdir(this.deps.dir).catch(() => []);
    const versions = entries.filter((entry) => /^\d+(\.\d+)+$/.test(entry));
    const present = await Promise.all(
      versions.map(async (version) => {
        try {
          await access(join(this.deps.dir, version, APP, ...EXECUTABLE), constants.X_OK);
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

  /** Each downloaded copy is 750 MB: older ones go once no browser runs them. */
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

export function compareVersions(a: string, b: string): number {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

const PolicyFile = z.record(z.string(), z.unknown());

/** The real Mac: hdiutil, ditto, codesign and plutil. */
export const macTools: MacTools = {
  async copyFromImage(image, app, into) {
    const mount = join(into, 'mount');
    await mkdir(mount);
    await run('hdiutil', [
      'attach',
      '-nobrowse',
      '-readonly',
      '-noautoopen',
      '-mountpoint',
      mount,
      image,
    ]);
    try {
      // Without extended attributes: Finder info on the copy fails codesign's strict check.
      await run('ditto', ['--norsrc', '--noextattr', '--noqtn', join(mount, app), join(into, app)]);
    } finally {
      await run('hdiutil', ['detach', '-force', mount]).catch((error: unknown) =>
        log.warn('browser.detach_failed', { error: String(error) }),
      );
    }
  },
  async verify(app) {
    await run('codesign', ['--verify', '--deep', '--strict', app]);
    // codesign describes the signature on stderr.
    const { stderr } = await run('codesign', ['-dv', app]);
    const team = /^TeamIdentifier=(.+)$/m.exec(stderr)?.[1];
    const id = /^Identifier=(.+)$/m.exec(stderr)?.[1];
    if (team !== GOOGLE_TEAM || id !== BUNDLE_ID)
      throw new Error('The download is not Google Chrome');
  },
  async version(app) {
    const plist = join(app, 'Contents', 'Info.plist');
    const { stdout } = await run('plutil', [
      '-extract',
      'CFBundleShortVersionString',
      'raw',
      plist,
    ]);
    return stdout.trim();
  },
  async diskBytes(path) {
    const { stdout } = await run('du', ['-sk', path]);
    return Number(stdout.split('\t')[0]) * 1024;
  },
  async policies() {
    const user = process.env.USER ?? '';
    const files = [
      '/Library/Managed Preferences/com.google.Chrome.plist',
      join('/Library/Managed Preferences', user, 'com.google.Chrome.plist'),
    ];
    const found: Record<string, unknown>[] = [];
    for (const file of files) {
      try {
        const { stdout } = await run('plutil', ['-convert', 'json', '-o', '-', file]);
        found.push(PolicyFile.parse(JSON.parse(stdout)));
      } catch {
        // No policy file there.
      }
    }
    return found;
  },
};

async function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}
