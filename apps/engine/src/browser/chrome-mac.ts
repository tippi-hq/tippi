import { execFile } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { log } from '../log.js';
import type { ChromeSystem } from './chrome.js';

const run = promisify(execFile);

const APP = 'Google Chrome.app';
/** Google LLC's Apple team: a download signed by anyone else is not Chrome. */
const GOOGLE_TEAM = 'EQHXZ8M8AV';
const BUNDLE_ID = 'com.google.Chrome';

const PolicyFile = z.record(z.string(), z.unknown());

/** The real Mac: hdiutil, ditto, codesign and plutil. */
export const macChrome: ChromeSystem = {
  // Universal only. Thinning it would break Google's signature, so it stays whole.
  url: 'https://dl.google.com/chrome/mac/universal/stable/GGRO/googlechrome.dmg',
  expected: { download: 291_000_000, disk: 755_000_000 },
  executable: ['Contents', 'MacOS', 'Google Chrome'],
  installed: [join('/Applications', APP), join(homedir(), 'Applications', APP)],
  get: {
    kind: 'copy',
    app: APP,
    async unpack(image, into) {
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
        await run('ditto', [
          '--norsrc',
          '--noextattr',
          '--noqtn',
          join(mount, APP),
          join(into, APP),
        ]);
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
