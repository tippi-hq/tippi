import { execFile } from 'node:child_process';
import { access, readdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { log } from '../log.js';
import { powershell } from '../sandbox/shell-command.js';
import { type ChromeSystem, ChromeUnusable, compareVersions } from './chrome.js';

const run = promisify(execFile);

const FOLDER = join('Google', 'Chrome', 'Application');
/** It takes under a minute. One that hangs must not hold up every browser task for good. */
const INSTALL_MS = 10 * 60_000;
const CHECK_MS = 2 * 60_000;
/**
 * tippi itself is an x64 program, which Windows on ARM runs too, so Node says x64 there. The
 * processor's name doesn't. Google's x64 installer ends well on ARM, having installed nothing.
 */
const ON_ARM = /^ARM/i.test(process.env.PROCESSOR_IDENTIFIER ?? '');
const [AP, INSTALLER] = ON_ARM
  ? ['arm64-stable-statsdef_1', 'ChromeStandaloneSetupArm64.exe']
  : ['x64-stable-statsdef_1', 'ChromeStandaloneSetup64.exe'];
/** What starts when the user signs in. A new Windows account may not have it yet. */
const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const FAILED =
  'Google’s installer couldn’t install Chrome. Installing it from google.com/chrome works too.';
const forUser = join(process.env.LOCALAPPDATA ?? '', FOLDER);

/**
 * Chrome on Windows. Google has only an installer for it, which tippi runs for the user alone: that
 * needs no administrator, and from then on it is their own Chrome, which Google keeps up to date.
 */
export const windowsChrome: ChromeSystem = {
  // What Google's download page gives for one user (needsadmin=false).
  url: `https://dl.google.com/tag/s/appguid%3D%7B8A69D345-D564-463C-AFF1-A69D9E530F96%7D%26needsadmin%3Dfalse%26ap%3D${AP}%26appname%3DGoogle%2520Chrome/chrome/install/${INSTALLER}`,
  expected: { download: 176_000_000, disk: 700_000_000 },
  executable: ['chrome.exe'],
  installed: [
    join(process.env.ProgramFiles ?? 'C:\\Program Files', FOLDER),
    join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', FOLDER),
    forUser,
  ],
  get: {
    kind: 'install',
    async install(download, signal) {
      const installer = `${download}.exe`;
      await rename(download, installer);
      await signedByGoogle(installer);
      signal.throwIfAborted();
      try {
        // Google's updater adds itself to this list, and gives up where there is none.
        // Where a policy forbids the tool the list may well be there, so the installer still tries.
        await run('reg.exe', ['add', RUN_KEY, '/f']).catch(() =>
          log.warn('browser.run_key_failed'),
        );
        await run(installer, ['/silent', '/install'], { timeout: INSTALL_MS });
        await access(join(forUser, 'chrome.exe'));
      } catch (error) {
        throw new ChromeUnusable(FAILED, error);
      }
    },
  },
  async version(app) {
    // Chrome opens a window when asked for its version here. It names a folder by it.
    const versions = (await readdir(app)).filter((name) => /^\d+(\.\d+){3}$/.test(name));
    const newest = versions.sort(compareVersions).at(-1);
    if (!newest) throw new Error('Chrome has no version');
    return newest;
  },
  async policies() {
    const found: Record<string, unknown>[] = [];
    for (const root of ['HKLM', 'HKCU']) {
      const key = `${root}\\SOFTWARE\\Policies\\Google\\Chrome`;
      try {
        const { stdout } = await run('reg.exe', ['query', key, '/v', 'RemoteDebuggingAllowed']);
        found.push({ RemoteDebuggingAllowed: !/REG_DWORD\s+0x0\b/.test(stdout) });
      } catch {
        // No such policy.
      }
    }
    return found;
  },
};

/** Throws unless Windows says the file is as Google signed it. */
export async function signedByGoogle(file: string): Promise<void> {
  const script =
    '$s = Get-AuthenticodeSignature -LiteralPath $env:TIPPI_FILE; "$($s.Status) $($s.SignerCertificate.Subject)"';
  // Without the path newer PowerShells set, from whose modules this one can't load its own.
  const { PSModulePath: _, ...env } = process.env;
  const { stdout } = await run(
    powershell(),
    ['-NoProfile', '-NonInteractive', '-Command', script],
    {
      env: { ...env, TIPPI_FILE: file },
      timeout: CHECK_MS,
    },
  );
  if (!/^Valid .*\bO=Google LLC(,|$)/.test(stdout.trim())) {
    throw new Error('The download is not Google Chrome');
  }
}
