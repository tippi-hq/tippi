import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChromeSetup } from '@tippi/protocol';
import { describe, expect, it } from 'vitest';
import {
  ChromeCancelled,
  ChromeDownloadError,
  ChromeInstall,
  compareVersions,
  type MacTools,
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

function macTools(
  options: { version?: string; policies?: Record<string, unknown>[]; badSignature?: boolean } = {},
) {
  const copied: string[] = [];
  const tools: MacTools = {
    copyFromImage: async (_image, _app, into) => {
      copied.push(into);
      await fakeApp(into);
    },
    verify: async () => {
      if (options.badSignature) throw new Error('not signed by Google');
    },
    version: async () => options.version ?? '160.0.1.2',
    diskBytes: async () => 755_000_000,
    policies: async () => options.policies ?? [],
  };
  return { tools, copied };
}

/** Google's DMG as a stream of `size` bytes, which waits for `gate` before it ends. */
function dmgFetch(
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

function install(options: {
  installed?: string[];
  mac?: MacTools;
  fetch?: typeof globalThis.fetch;
}) {
  const changes: ChromeSetup[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'tippi-chrome-'));
  const chrome = new ChromeInstall({
    dir,
    installed: options.installed ?? [],
    clock: { now: () => 5_000 },
    onChange: (setup) => changes.push(setup),
    fetch: options.fetch ?? dmgFetch().fetch,
    mac: options.mac ?? macTools().tools,
  });
  return { chrome, changes, dir };
}

describe('ChromeInstall', () => {
  it('uses the Mac’s own Chrome, downloading nothing', async () => {
    const applications = mkdtempSync(join(tmpdir(), 'tippi-apps-'));
    const app = await fakeApp(applications);
    const { fetch, requests } = dmgFetch();
    const { chrome } = install({ installed: ['/nowhere/Google Chrome.app', app], fetch });
    expect(await chrome.refresh()).toMatchObject({
      state: 'ready',
      source: 'installed',
      version: '160.0.1.2',
    });
    expect(await chrome.executable()).toBe(join(app, 'Contents', 'MacOS', 'Google Chrome'));
    expect(requests).toEqual([]);
  });

  it('needs a download when a policy blocks automation in the Mac’s own Chrome', async () => {
    const app = await fakeApp(mkdtempSync(join(tmpdir(), 'tippi-apps-')));
    const { tools } = macTools({ policies: [{ RemoteDebuggingAllowed: false }] });
    const { chrome } = install({ installed: [app], mac: tools });
    const setup = await chrome.refresh();
    expect(setup).toMatchObject({ state: 'missing', source: null });
    expect(setup.blocked).toMatch(/policy/);
    expect(await chrome.executable()).toBeUndefined();
  });

  it('downloads Google’s DMG once, verifies it and keeps the app', async () => {
    const { fetch, requests } = dmgFetch({ size: 2000 });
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
      diskBytes: 755_000_000,
    });
    expect(await chrome.executable()).toBe(
      join(dir, '160.0.1.2', APP, 'Contents', 'MacOS', 'Google Chrome'),
    );
  });

  it('keeps nothing when the download is cancelled, and says so until Retry', async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { chrome } = install({ fetch: dmgFetch({ gate }).fetch });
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
    const tools: MacTools = {
      ...macTools().tools,
      verify: async () => cancelling.cancel(),
    };
    const { chrome, dir } = install({ mac: tools });
    cancelling.cancel = () => chrome.cancel();
    await expect(chrome.download()).rejects.toBeInstanceOf(ChromeCancelled);
    expect(readdirSync(dir)).toEqual([]);
    expect(await chrome.executable()).toBeUndefined();
  });

  it('fails a download Google refuses, or one not signed by Google', async () => {
    const refused = install({ fetch: dmgFetch({ status: 503 }).fetch }).chrome;
    await expect(refused.download()).rejects.toBeInstanceOf(ChromeDownloadError);
    expect(refused.setup().state).toBe('failed');

    const forged = install({ mac: macTools({ badSignature: true }).tools }).chrome;
    await expect(forged.download()).rejects.toBeInstanceOf(ChromeDownloadError);
    expect(forged.setup().state).toBe('failed');
    expect(await forged.executable()).toBeUndefined();
  });

  it('keeps the running copy when Google’s DMG changed but its version didn’t', async () => {
    let fetch = dmgFetch({ etag: '"v1"' }).fetch;
    const { chrome, dir } = install({ fetch: (url, init) => fetch(url, init) });
    await chrome.download();
    await chrome.executable();
    // Something only the copy Chrome runs from has: it must not be swapped under it.
    const marker = join(dir, '160.0.1.2', APP, 'running');
    writeFileSync(marker, '');
    fetch = dmgFetch({ etag: '"v2"' }).fetch;
    await chrome.checkForUpdate();
    expect(existsSync(marker)).toBe(true);
    expect(readFileSync(join(dir, '160.0.1.2', 'origin.json'), 'utf8')).toContain('v2');
    expect(chrome.setup()).toMatchObject({ state: 'ready', updateVersion: null });
  });

  it('downloads a newer copy when Google’s DMG changed, used from the next start', async () => {
    const first = dmgFetch({ etag: '"v1"' });
    let fetch = first.fetch;
    const mac = { version: '160.0.1.2' };
    const tools: MacTools = { ...macTools().tools, version: async () => mac.version };
    const { chrome, dir } = install({ fetch: (url, init) => fetch(url, init), mac: tools });
    await chrome.download();
    const running = await chrome.executable();

    // The same DMG: nothing to do.
    await chrome.checkForUpdate();
    expect(first.requests.filter((each) => each.method === 'GET')).toHaveLength(1);

    const second = dmgFetch({ etag: '"v2"' });
    fetch = second.fetch;
    mac.version = '161.0.0.1';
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
