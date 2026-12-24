import { execFile } from 'node:child_process';
import { open, readdir, readFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { untar } from '../untar.js';
import { type ChromeSystem, ChromeUnusable } from './chrome.js';

const run = promisify(execFile);

const POLICIES = '/etc/opt/chrome/policies/managed';
const PolicyFile = z.record(z.string(), z.unknown());

/**
 * Chrome on Linux. Google has only packages for it, so tippi takes the program out of the Debian
 * one, which works on every system: installing it would need the user's password. What vouches for
 * it is the HTTPS connection to Google, since not every system can check the package's signature.
 */
export const linuxChrome: ChromeSystem = {
  url: `https://dl.google.com/linux/direct/google-chrome-stable_current_${process.arch === 'arm64' ? 'arm64' : 'amd64'}.deb`,
  expected: { download: 152_000_000, disk: 482_000_000 },
  executable: ['chrome'],
  installed: ['/opt/google/chrome'],
  get: {
    kind: 'copy',
    app: 'chrome',
    async unpack(download, into) {
      await unpackDeb(download, into);
      await rename(join(into, 'opt/google/chrome'), join(into, 'chrome'));
    },
    async verify(app) {
      await linuxChrome.version(app);
    },
  },
  async version(app) {
    const { stdout } = await run(join(app, 'chrome'), ['--version']).catch((error: unknown) => {
      const library = /loading shared libraries: ([^\s:]+)/.exec(String(error))?.[1];
      if (!library) throw new ChromeUnusable('Google’s Chrome doesn’t run on this system.', error);
      throw new ChromeUnusable(
        `Chrome needs ${library}, which this computer doesn’t have. Installing Google Chrome with the system’s package manager adds it.`,
        error,
      );
    });
    const version = /^Google Chrome (\d+(?:\.\d+)+)/.exec(stdout)?.[1];
    if (!version) throw new Error('The download is not Google Chrome');
    return version;
  },
  async policies() {
    const found: Record<string, unknown>[] = [];
    for (const name of await readdir(POLICIES).catch(() => [])) {
      try {
        found.push(PolicyFile.parse(JSON.parse(await readFile(join(POLICIES, name), 'utf8'))));
      } catch {
        // Not a policy Chrome would read either.
      }
    }
    return found;
  },
};

const AR_START = 8;
const AR_HEADER = 60;

/**
 * Unpacks Chrome's folder from a .deb: an `ar` archive with the files in `data.tar.<compression>`.
 * Only Debian's family has tools for it, but its shape is simple: for each file a 60-byte header
 * with the name first and the size at 48, then the file, padded to an even length.
 */
async function unpackDeb(deb: string, into: string): Promise<void> {
  const file = await open(deb);
  try {
    const { size: end } = await file.stat();
    const header = Buffer.alloc(AR_HEADER);
    for (let at = AR_START; at < end; ) {
      await file.read(header, 0, AR_HEADER, at);
      const name = header.toString('latin1', 0, 16).trim();
      const size = Number(header.toString('latin1', 48, 58));
      if (!Number.isSafeInteger(size) || size <= 0) break;
      const start = at + AR_HEADER;
      const compression = /^data\.tar\.(xz|zst)/.exec(name)?.[1];
      if (compression) {
        const data = file.createReadStream({ start, end: start + size - 1, autoClose: false });
        const args = [
          compression === 'xz' ? '--xz' : '--zstd',
          '--no-same-owner',
          `--directory=${into}`,
          // Chrome refuses to start beside a sandbox helper that root doesn't own. It has another.
          '--exclude=*/chrome-sandbox',
          './opt/google/chrome',
        ];
        await untar(args, data).catch((error: unknown) => {
          throw new ChromeUnusable(
            `Chrome couldn’t be unpacked. That needs the tar and ${compression === 'xz' ? 'xz' : 'zstd'} programs, and free disk space.`,
            error,
          );
        });
        return;
      }
      at = start + size + (size % 2);
    }
    throw new Error('Google’s package has no files in it');
  } finally {
    await file.close();
  }
}
