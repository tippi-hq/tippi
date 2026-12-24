import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { type ChromeCopy, ChromeInstall, ChromeUnusable } from '../src/browser/chrome.js';
import { linuxChrome } from '../src/browser/chrome-linux.js';
import { launchChrome } from '../src/browser/launch.js';

const google = linuxChrome.get as ChromeCopy;

/** A package as Google builds it, whose Chrome is a script. */
function deb(script: string): string {
  const work = mkdtempSync(join(tmpdir(), 'tippi-deb-'));
  const chrome = join(work, 'files/opt/google/chrome');
  mkdirSync(chrome, { recursive: true });
  writeFileSync(join(chrome, 'chrome'), `#!/bin/sh\n${script}\n`);
  chmodSync(join(chrome, 'chrome'), 0o755);
  writeFileSync(join(chrome, 'chrome-sandbox'), '');
  mkdirSync(join(work, 'files/etc'));
  writeFileSync(join(work, 'files/etc/other'), '');
  const tar = join(work, 'data.tar');
  execFileSync('tar', ['-cf', tar, '-C', join(work, 'files'), '.']);
  // More than tar reads: it stops at the archive's end, while the rest is still being written.
  appendFileSync(tar, Buffer.alloc(40_000_000));
  appendFileSync(tar, randomBytes(4_000_000));
  execFileSync('xz', ['-0', tar]);
  const file = (name: string, data: Buffer) => [
    Buffer.from(
      `${name.padEnd(16)}${'0'.padEnd(12)}${'0'.padEnd(6)}${'0'.padEnd(6)}${'100644'.padEnd(8)}${String(data.length).padEnd(10)}\x60\n`,
    ),
    data,
    Buffer.alloc(data.length % 2),
  ];
  const path = join(work, 'chrome.deb');
  writeFileSync(
    path,
    Buffer.concat([
      Buffer.from('!<arch>\n'),
      ...file('debian-binary', Buffer.from('2.0\n')),
      // An odd length, so the next file starts after a byte of padding.
      ...file('control.tar.xz', Buffer.from('odd')),
      ...file('data.tar.xz', readFileSync(`${tar}.xz`)),
    ]),
  );
  return path;
}

describe.runIf(process.platform === 'linux')('Chrome on Linux', () => {
  it('takes only Chrome’s folder out of Google’s package', async () => {
    const into = mkdtempSync(join(tmpdir(), 'tippi-unpacked-'));
    await google.unpack(deb('echo "Google Chrome 160.0.1.2 "'), into);
    const app = join(into, google.app);
    await google.verify(app);
    expect(await linuxChrome.version(app)).toBe('160.0.1.2');
    expect(existsSync(join(into, 'etc'))).toBe(false);
    // Without root it can't be owned as Chrome asks, and Chrome won't start beside it.
    expect(existsSync(join(app, 'chrome-sandbox'))).toBe(false);
  });

  it('refuses something else, and names a library that is missing', async () => {
    const verify = async (script: string) => {
      const into = mkdtempSync(join(tmpdir(), 'tippi-unpacked-'));
      await google.unpack(deb(script), into);
      await google.verify(join(into, google.app));
    };
    await expect(verify('echo "Other 1.2"')).rejects.toThrow('not Google Chrome');
    const missing =
      'echo "chrome: error while loading shared libraries: libnss3.so: cannot open" >&2; exit 127';
    await expect(verify('exit 1')).rejects.toBeInstanceOf(ChromeUnusable);
    const failed = verify(missing);
    await expect(failed).rejects.toBeInstanceOf(ChromeUnusable);
    await expect(failed).rejects.toThrow('Chrome needs libnss3.so');
  });

  // Hundreds of MB from Google, so only where CI asks for it, after the app's admin setup.
  it.runIf(process.env.TIPPI_TEST_CHROME)(
    'downloads the real Chrome, and opens a page in its own sandbox',
    async () => {
      // Where the app keeps it, which is what the setup lets make a sandbox.
      const home = join(homedir(), '.local/share/tippi/browser');
      const chrome = new ChromeInstall({
        dir: join(home, 'chrome'),
        system: { ...linuxChrome, installed: [] },
        clock: { now: () => Date.now() },
        onChange: () => {},
      });
      await chrome.download();
      console.info('Chrome:', JSON.stringify(chrome.setup()));
      const executable = await chrome.executable();
      if (!executable) throw new Error('There is no Chrome');
      const server = createServer((_request, response) => {
        response.setHeader('content-type', 'text/html');
        response.end('<title>works</title>');
      }).listen(0, '127.0.0.1');
      const browser = await launchChrome({
        executable,
        profile: join(home, 'profiles/test'),
        window: false,
      });
      try {
        const page = await browser.newPage();
        const { port } = server.address() as AddressInfo;
        await page.goto(`http://127.0.0.1:${port}/`);
        expect(await page.title()).toBe('works');
        expect(await page.evaluate(() => navigator.userAgent)).not.toContain('Headless');
      } finally {
        await browser.close();
        server.close();
      }
      // Ubuntu lets it make a sandbox only where the setup said, as on a computer without that
      // setup: tippi must say so, and never start Chrome without one.
      const elsewhere = join(mkdtempSync(join(tmpdir(), 'tippi-chrome-')), 'chrome');
      cpSync(dirname(executable), elsewhere, { recursive: true });
      const refused = launchChrome({
        executable: join(elsewhere, 'chrome'),
        profile: join(home, 'profiles/refused'),
        window: false,
      });
      await expect(refused).rejects.toThrow('press Set up in Settings');
    },
    300_000,
  );
});
