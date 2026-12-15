import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

/** The OS keychain. Secrets at rest are always keyed from here, on every platform. */
export interface Keychain {
  get(account: string): Promise<string | undefined>;
  set(account: string, value: string): Promise<void>;
}

const SERVICE = 'Dotkin';
const SECURITY = '/usr/bin/security';
const ITEM_NOT_FOUND = 44;

/** macOS login keychain, through the system's own `security` tool (nothing to install). */
export function macosKeychain(): Keychain {
  return {
    async get(account) {
      try {
        const { stdout } = await promisify(execFile)(SECURITY, [
          'find-generic-password',
          '-s',
          SERVICE,
          '-a',
          account,
          '-w',
        ]);
        return stdout.trim();
      } catch (error) {
        if ((error as { code?: unknown }).code === ITEM_NOT_FOUND) return undefined;
        throw new Error('Could not read from the macOS keychain', { cause: error });
      }
    },
    // The value goes over stdin, not argv, so it never shows in the process list.
    set: (account, value) =>
      new Promise((resolve, reject) => {
        if (!/^[A-Za-z0-9_-]+$/.test(value) || !/^[A-Za-z0-9_-]+$/.test(account)) {
          reject(new Error('Keychain values must be base64url'));
          return;
        }
        const child = spawn(SECURITY, ['-i'], { stdio: ['pipe', 'ignore', 'pipe'] });
        let stderr = '';
        child.stderr.on('data', (chunk: Buffer) => {
          stderr += chunk.toString();
        });
        child.on('error', reject);
        child.on('close', (code) =>
          code === 0 && stderr.trim() === ''
            ? resolve()
            : reject(new Error(`Could not write to the macOS keychain (exit ${code})`)),
        );
        child.stdin.end(`add-generic-password -U -s ${SERVICE} -a ${account} -w ${value}\n`);
      }),
  };
}

/** In-memory keychain for tests. */
export function memoryKeychain(): Keychain {
  const items = new Map<string, string>();
  return {
    get: async (account) => items.get(account),
    set: async (account, value) => {
      items.set(account, value);
    },
  };
}

/**
 * The keychain for this OS. Windows and Linux get theirs when those apps ship; until then the
 * engine still starts there, and only storing or reading a secret fails.
 */
export function systemKeychain(): Keychain {
  if (process.platform === 'darwin') return macosKeychain();
  const unsupported = async (): Promise<never> => {
    throw new Error(`No keychain support for ${process.platform} yet`);
  };
  return { get: unsupported, set: unsupported };
}
