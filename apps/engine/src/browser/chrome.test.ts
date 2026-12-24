import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChromeSetup } from '@tippi/protocol';
import { describe, expect, it } from 'vitest';
import {
  ChromeCancelled,
  type ChromeCopy,
  ChromeDownloadError,
  ChromeInstall,
  type ChromeSystem,
  ChromeUnusable,
  compareVersions,
} from './chrome.js';

const APP = 'Google Chrome.app';

/** A Chrome app folder with an executable, which is all ChromeInstall looks for. */
async function fakeApp(parent: string): Promise<string> {
  const app = join(parent, APP);
  await mkdir(join(app, 'Contents', 'MacOS'), { recursive: true });
  const executable = join(app, 'Contents', 'MacOS', 'Google Chrome');
  await writeFile(executable, '');
  await chmod(executable, 0o755);
  return app;
}

function fakeSystem(
  options: {
    installed?: string[];
    version?: string;
    policies?: Record<string, unknown>[];
    badSignature?: boolean;
  } = {},
) {
  const system: ChromeSystem = {
    url: 'https://dl.google.com/chrome',
    expected: { download: 1_000, disk: 2_000 },
    executable: ['Contents', 'MacOS', 'Google Chrome'],
    installed: options.installed ?? [],
    get: {
      kind: 'copy',
      app: APP,
      unpack: async (_download, into) => {
        await fakeApp(into);
      },
      verify: async () => {
        if (options.badSignature) throw new Error('not signed by Google');
      },
    },
    version: async () => options.version ?? '160.0.1.2',
    policies: async () => options.policies ?? [],
  };
  return system;
}

/** Google's download as a stream of `size` bytes, which waits for `gate` before it ends. */
function googleFetch(
  options: { size?: number; etag?: string; status?: number; gate?: Promise<void> } = {},
) {
  const requests: { method: string }[] = [];
  const fetch: typeof globalThis.fetch = async (_url, init) => {
    requests.push({ method: init?.method ?? 'GET' });
    const size = options.size ?? 1000;
    const headers = { 'content-length': String(size), etag: options.etag ?? '"v1"' };
    if (init?.method === 'HEAD') return new Response(null, { status: 200, headers });
    if (options.status) return new Response('no', { status: options.status });
    const signal = init?.signal;
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(new Uint8Array(size / 2));
        await options.gate;
        if (signal?.aborted) return controller.error(signal.reason);
        controller.enqueue(new Uint8Array(size / 2));
        controller.close();
      },
    });
    return new Response(body, { status: 200, headers });
  };
  return { fetch, requests };
}

function install(options: { system?: ChromeSystem; fetch?: typeof globalThis.fetch }) {
  const changes: ChromeSetup[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'tippi-chrome-'));
  const chrome = new ChromeInstall({
    dir,
    system: options.system ?? fakeSystem(),
    clock: { now: () => 5_000 },
    onChange: (setup) => changes.push(setup),
    fetch: options.fetch ?? googleFetch().fetch,
  });
  return { chrome, changes, dir };
}

describe('ChromeInstall', () => {
  it('uses the user’s own Chrome, downloading nothing', async () => {
    const applications = mkdtempSync(join(tmpdir(), 'tippi-apps-'));
    const app = await fakeApp(applications);
    const { fetch, requests } = googleFetch();
    const { chrome } = install({
      system: fakeSystem({ installed: ['/nowhere/Google Chrome.app', app] }),
      fetch,
    });
    expect(await chrome.refresh()).toMatchObject({
      state: 'ready',
      source: 'installed',
      version: '160.0.1.2',
    });
    expect(await chrome.executable()).toBe(join(app, 'Contents', 'MacOS', 'Google Chrome'));
    expect(requests).toEqual([]);
  });

  it('downloads one, once, when the user’s own Chrome can’t run', async () => {
    const app = await fakeApp(mkdtempSync(join(tmpdir(), 'tippi-apps-')));
    const { fetch, requests } = googleFetch();
    const fake = fakeSystem({ installed: [app] });
    const version = async (of: string) => {
      if (of === app) throw new Error('a library is missing');
      return fake.version(of);
    };
    const { chrome, dir } = install({ system: { ...fake, version }, fetch });
    expect(await chrome.executable()).toBeUndefined();
    await chrome.download();
    expect(await chrome.executable()).toContain(dir);
    expect(requests).toHaveLength(1);
  });

  it('needs a download when a policy blocks automation in the user’s own Chrome', async () => {
    const app = await fakeApp(mkdtempSync(join(tmpdir(), 'tippi-apps-')));
    const policies = [{ RemoteDebuggingAllowed: false }];
    const { chrome } = install({ system: fakeSystem({ installed: [app], policies }) });
    const setup = await chrome.refresh();
    expect(setup).toMatchObject({ state: 'missing', source: null });
    expect(setup.blocked).toMatch(/policy/);
    expect(await chrome.executable()).toBeUndefined();
  });

  it('downloads Google’s download once, verifies it and keeps the app', async () => {
    const { fetch, requests } = googleFetch({ size: 2000 });
    const { chrome, changes, dir } = install({ fetch });
    expect((await chrome.refresh()).state).toBe('missing');
    // Two asks at once share one download.
    const [version, again] = await Promise.all([chrome.download(), chrome.download()]);
    expect(version).toBe('160.0.1.2');
    expect(again).toBe(version);
    expect(requests).toHaveLength(1);
    expect(changes.some((change) => change.state === 'downloading')).toBe(true);
    expect(chrome.setup()).toMatchObject({
      state: 'ready',
      source: 'downloaded',
      version: '160.0.1.2',
      received: 2000,
      total: 2000,
    });
    expect(await chrome.executable()).toBe(
      join(dir, '160.0.1.2', APP, 'Contents', 'MacOS', 'Google Chrome'),
    );
  });

  it('installs Chrome where Google has only an installer, and keeps no copy', async () => {
    const applications = mkdtempSync(join(tmpdir(), 'tippi-apps-'));
    const system: ChromeSystem = {
      ...fakeSystem({ installed: [join(applications, APP)] }),
      get: { kind: 'install', install: async () => void (await fakeApp(applications)) },
    };
    const { chrome, dir } = install({ system });
    expect((await chrome.refresh()).state).toBe('missing');
    expect(await chrome.download()).toBe('160.0.1.2');
    expect(chrome.setup()).toMatchObject({ state: 'ready', source: 'installed' });
    expect(await chrome.executable()).toContain(applications);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('installs nothing where a policy would block that Chrome too', async () => {
    const { fetch, requests } = googleFetch();
    const system: ChromeSystem = {
      ...fakeSystem({ policies: [{ RemoteDebuggingAllowed: false }] }),
      get: { kind: 'install', install: async () => {} },
    };
    const { chrome } = install({ system, fetch });
    // Told at once, before the chat says that Chrome is being installed.
    await expect(chrome.executable()).rejects.toBeInstanceOf(ChromeUnusable);
    await expect(chrome.download()).rejects.toThrow(/policy/);
    expect(requests).toEqual([]);
  });

  it('removes what a download that never finished left behind', async () => {
    const { chrome, dir } = install({});
    await chrome.download();
    await mkdir(join(dir, '.download-abc'));
    await chrome.removeLeftovers();
    expect(readdirSync(dir)).toEqual(['160.0.1.2']);
  });

  it('keeps nothing when the download is cancelled, and says so until Retry', async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { chrome } = install({ fetch: googleFetch({ gate }).fetch });
    const downloading = chrome.download();
    await new Promise((resolve) => setTimeout(resolve, 10));
    chrome.cancel();
    release();
    await expect(downloading).rejects.toBeInstanceOf(ChromeCancelled);
    expect(chrome.setup()).toMatchObject({ state: 'cancelled', received: 0 });
    expect((await chrome.refresh()).state).toBe('cancelled');
    expect(await chrome.executable()).toBeUndefined();
  });

  it('keeps nothing when cancelled while the download is being checked', async () => {
    const cancelling = { cancel: () => {} };
    const fake = fakeSystem();
    const get = { ...fake.get, verify: async () => cancelling.cancel() } as ChromeCopy;
    const system: ChromeSystem = { ...fake, get };
    const { chrome, dir } = install({ system });
    cancelling.cancel = () => chrome.cancel();
    await expect(chrome.download()).rejects.toBeInstanceOf(ChromeCancelled);
    expect(readdirSync(dir)).toEqual([]);
    expect(await chrome.executable()).toBeUndefined();
  });

  it('fails a download Google refuses, or one not signed by Google', async () => {
    const refused = install({ fetch: googleFetch({ status: 503 }).fetch }).chrome;
    await expect(refused.download()).rejects.toBeInstanceOf(ChromeDownloadError);
    expect(refused.setup().state).toBe('failed');

    const forged = install({ system: fakeSystem({ badSignature: true }) }).chrome;
    await expect(forged.download()).rejects.toBeInstanceOf(ChromeDownloadError);
    expect(forged.setup().state).toBe('failed');
    expect(await forged.executable()).toBeUndefined();
  });

  it('keeps the running copy when Google’s download changed but its version didn’t', async () => {
    let fetch = googleFetch({ etag: '"v1"' }).fetch;
    const { chrome, dir } = install({ fetch: (url, init) => fetch(url, init) });
    await chrome.download();
    await chrome.executable();
    // Something only the copy Chrome runs from has: it must not be swapped under it.
    const marker = join(dir, '160.0.1.2', APP, 'running');
    writeFileSync(marker, '');
    fetch = googleFetch({ etag: '"v2"' }).fetch;
    await chrome.checkForUpdate();
    expect(existsSync(marker)).toBe(true);
    expect(readFileSync(join(dir, '160.0.1.2', 'origin.json'), 'utf8')).toContain('v2');
    expect(chrome.setup()).toMatchObject({ state: 'ready', updateVersion: null });
  });

  it('downloads a newer copy when Google’s download changed, used from the next start', async () => {
    const first = googleFetch({ etag: '"v1"' });
    let fetch = first.fetch;
    const current = { version: '160.0.1.2' };
    const system: ChromeSystem = { ...fakeSystem(), version: async () => current.version };
    const { chrome, dir } = install({ fetch: (url, init) => fetch(url, init), system });
    await chrome.download();
    const running = await chrome.executable();

    // The same download: nothing to do.
    await chrome.checkForUpdate();
    expect(first.requests.filter((each) => each.method === 'GET')).toHaveLength(1);

    const second = googleFetch({ etag: '"v2"' });
    fetch = second.fetch;
    current.version = '161.0.0.1';
    await chrome.checkForUpdate();
    expect(chrome.setup()).toMatchObject({
      version: '161.0.0.1',
      updateVersion: '161.0.0.1',
      checkedAt: 5_000,
    });
    // The next browser start takes it; the old copy goes once the browser running it closes.
    expect(await chrome.executable()).toBe(
      join(dir, '161.0.0.1', APP, 'Contents', 'MacOS', 'Google Chrome'),
    );
    expect(chrome.setup().updateVersion).toBeNull();
    expect(existsSync(join(dir, '160.0.1.2'))).toBe(true);
    await chrome.release(running ?? '');
    expect(existsSync(join(dir, '160.0.1.2'))).toBe(false);
    expect(existsSync(join(dir, '161.0.0.1'))).toBe(true);
  });
});

describe('compareVersions', () => {
  it('orders Chrome versions by number, not text', () => {
    expect(['160.0.10.1', '160.0.9.1', '159.1.0.0'].sort(compareVersions)).toEqual([
      '159.1.0.0',
      '160.0.9.1',
      '160.0.10.1',
    ]);
  });
});
