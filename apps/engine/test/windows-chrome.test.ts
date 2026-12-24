import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ChromeInstall } from '../src/browser/chrome.js';
import { signedByGoogle, windowsChrome } from '../src/browser/chrome-windows.js';
import { launchChrome } from '../src/browser/launch.js';

describe.runIf(process.platform === 'win32')('Chrome on Windows', () => {
  it('runs no installer Google didn’t sign', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'tippi-unsigned-')), 'setup.exe');
    writeFileSync(file, 'MZ');
    await expect(signedByGoogle(file)).rejects.toThrow('not Google Chrome');
    // Signed, but by someone else.
    await expect(signedByGoogle(process.execPath)).rejects.toThrow('not Google Chrome');
  });

  // Installs a program, so only where CI asks for it, on a machine without Chrome.
  it.runIf(process.env.TIPPI_TEST_CHROME)(
    'installs the real Chrome for this user, and opens a page in it',
    async () => {
      const home = mkdtempSync(join(tmpdir(), 'tippi-browser-'));
      const chrome = new ChromeInstall({
        dir: join(home, 'chrome'),
        system: windowsChrome,
        clock: { now: () => Date.now() },
        onChange: () => {},
      });
      expect((await chrome.refresh()).state).toBe('missing');
      await chrome.download();
      console.info('Chrome:', JSON.stringify(chrome.setup()));
      const executable = await chrome.executable();
      if (!executable) throw new Error('There is no Chrome');
      expect(executable.startsWith(process.env.LOCALAPPDATA ?? '-')).toBe(true);
      expect(existsSync(executable)).toBe(true);
      const server = createServer((_request, response) => {
        response.setHeader('content-type', 'text/html');
        response.end('<title>works</title>');
      }).listen(0, '127.0.0.1');
      const browser = await launchChrome({
        executable,
        profile: join(home, 'profile'),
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
    },
    400_000,
  );
});
