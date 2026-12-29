import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CodexDownload,
  type CodexRelease,
  WINDOWS_CODEX,
} from '../src/cli-agents/codex-download.js';
import { CodexInstall } from '../src/cli-agents/codex-install.js';
import { TAR } from '../src/platform.js';

const run = promisify(execFile);
const VERSION = '999.0.0';

describe('Codex as Windows gets it', () => {
  let bytes: Buffer;
  let release: CodexRelease;
  let dir: string;
  const fetchUrl = vi.fn<typeof fetch>();

  /** An npm-style tarball holding a stand-in codex, and a release that pins it. */
  beforeAll(async () => {
    const root = await mkdtemp(join(tmpdir(), 'tippi-tgz-'));
    const bin = join(root, 'package', 'bin');
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, 'codex.exe'), `#!/bin/sh\necho "codex-cli ${VERSION}"\n`);
    await chmod(join(bin, 'codex.exe'), 0o755);
    await run(TAR, ['-czf', 'codex.tgz', 'package'], { cwd: root });
    bytes = await readFile(join(root, 'codex.tgz'));
    release = {
      version: VERSION,
      url: 'https://registry.test/codex.tgz',
      integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
      bytes: bytes.length,
      binary: ['bin', 'codex.exe'],
    };
  });

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tippi-codex-'));
    fetchUrl.mockReset().mockImplementation(async () => new Response(new Uint8Array(bytes)));
  });

  const stop = new AbortController().signal;

  it('unpacks the pinned build, and removes what older ones left', async () => {
    await mkdir(join(dir, '0.1.0'));
    await mkdir(join(dir, '.download-left'));
    const download = new CodexDownload(dir, release);
    await download.run(fetchUrl, stop);
    expect(await readFile(download.path, 'utf8')).toContain(VERSION);
    expect(await readdir(dir)).toEqual([VERSION]);
  });

  // Only Windows keeps a running program from being removed.
  it.runIf(process.platform === 'win32')('leaves an older Codex that still runs', async () => {
    const older = join(dir, '0.1.0', 'bin');
    await mkdir(older, { recursive: true });
    await writeFile(join(older, 'a-tool-it-uses'), '');
    await copyFile(process.execPath, join(older, 'codex.exe'));
    const running = spawn(join(older, 'codex.exe'), ['-e', 'setTimeout(() => {}, 60_000)']);
    await once(running, 'spawn');
    try {
      const download = new CodexDownload(dir, release);
      await download.run(fetchUrl, stop);
      expect(await readFile(download.path, 'utf8')).toContain(VERSION);
      expect((await readdir(older)).sort()).toEqual(['a-tool-it-uses', 'codex.exe']);
    } finally {
      running.kill();
      await once(running, 'exit');
    }
  });

  it('refuses a download whose hash does not match the pin', async () => {
    const download = new CodexDownload(dir, { ...release, integrity: 'sha512-other' });
    await expect(download.run(fetchUrl, stop)).rejects.toThrow('damaged');
    expect(await readdir(dir)).toEqual([]);
  });

  // The stand-in is a script, which Windows can't start.
  it.skipIf(process.platform === 'win32')('serves two installs with one download', async () => {
    const download = new CodexDownload(dir, release);
    const install = new CodexInstall({ fetchUrl, version: VERSION, download });
    expect(await install.status()).toEqual({ state: 'missing' });
    const cancelled = new AbortController();
    const first = install.path(undefined, cancelled.signal);
    const others = Promise.all([install.path(), install.path()]);
    cancelled.abort();
    await expect(first).rejects.toThrow('aborted');
    expect(await others).toEqual([download.path, download.path]);
    expect(await install.status()).toEqual({ state: 'ready' });
    expect(fetchUrl.mock.calls.length).toBeLessThanOrEqual(2);
  });

  // The stand-in is a script, which Windows can't start.
  it.skipIf(process.platform === 'win32')('says how far the download is', async () => {
    const rest = Promise.withResolvers<void>();
    const half = Math.round(bytes.length / 2);
    const body = async function* () {
      yield new Uint8Array(bytes.subarray(0, half));
      await rest.promise;
      yield new Uint8Array(bytes.subarray(half));
    };
    fetchUrl.mockImplementation(async () => new Response(ReadableStream.from(body())));
    const download = new CodexDownload(dir, release);
    const onInstall = vi.fn();
    const path = new CodexInstall({ fetchUrl, version: VERSION, download }).path(onInstall);
    await vi.waitFor(() => expect(onInstall).toHaveBeenLastCalledWith(half / bytes.length), {
      timeout: 5_000,
    });
    expect(onInstall).toHaveBeenNthCalledWith(1, null);
    rest.resolve();
    expect(await path).toBe(download.path);
  });

  // The stand-in is a script, which Windows can't start.
  it.skipIf(process.platform === 'win32')('replaces a Codex that no longer runs', async () => {
    const download = new CodexDownload(dir, release);
    await mkdir(dirname(download.path), { recursive: true });
    await writeFile(download.path, 'damaged');
    const install = new CodexInstall({ fetchUrl, version: VERSION, download });
    expect(await install.path()).toBe(download.path);
    expect(await install.status()).toEqual({ state: 'ready' });
  });

  it('stops waiting for another download as soon as its caller cancels', async () => {
    const quit = new AbortController();
    fetchUrl.mockImplementation(
      (_, init) =>
        new Promise((_resolve, reject) =>
          init?.signal?.addEventListener('abort', () => reject(new Error('stopped'))),
        ),
    );
    const download = new CodexDownload(dir, release);
    const install = new CodexInstall({ fetchUrl, version: VERSION, download });
    const first = expect(install.path(undefined, quit.signal)).rejects.toThrow('aborted');
    await vi.waitFor(() => expect(fetchUrl).toHaveBeenCalledOnce());

    const cancel = new AbortController();
    const second = install.path(undefined, cancel.signal);
    cancel.abort();
    await expect(second).rejects.toThrow('aborted');
    expect(await install.status()).toMatchObject({ state: 'downloading' });

    quit.abort();
    await first;
  });

  it('says so when it is offline', async () => {
    const install = new CodexInstall({
      fetchUrl: fetchUrl.mockRejectedValueOnce(new TypeError('fetch failed')),
      version: VERSION,
      download: new CodexDownload(dir, release),
    });
    await expect(install.path()).rejects.toThrow('Couldn’t install Codex');
    expect(await install.status()).toMatchObject({ state: 'failed' });
  });

  it('pins the build in pnpm-lock.yaml, which codex-acp depends on', async () => {
    const lock = await readFile(new URL('../../../pnpm-lock.yaml', import.meta.url), 'utf8');
    const version = /'@openai\/codex@(\d+\.\d+\.\d+)':/.exec(lock)?.[1];
    expect(WINDOWS_CODEX.version).toBe(version);
    expect(WINDOWS_CODEX.url).toContain(`/codex-${version}-win32-x64.tgz`);
    const entry = new RegExp(
      `'@openai/codex@${version}-win32-x64':\\n\\s+resolution: \\{integrity: (\\S+)\\}`,
    ).exec(lock);
    expect(entry?.[1]).toBe(WINDOWS_CODEX.integrity);
  });
});
