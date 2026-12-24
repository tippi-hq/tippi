import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

/** The OS keychain. Secrets at rest are always keyed from here, on every platform. */
export interface Keychain {
  get(account: string): Promise<string | undefined>;
  set(account: string, value: string): Promise<void>;
}

/** A keychain the engine can also delete from: where an older engine kept its key. */
export interface RemovableKeychain extends Keychain {
  delete(account: string): Promise<void>;
}

const SERVICE = 'tippi';
const SECURITY = '/usr/bin/security';
const ITEM_NOT_FOUND = 44;

/**
 * macOS login keychain, through the system's own `security` tool (nothing to install). Its items
 * trust `security`, so any program that runs it reads them without asking: the Mac app keeps the
 * key instead (`AppKeychain`), and this serves an engine started without it, in development.
 */
export function macosKeychain(): RemovableKeychain {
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
    async delete(account) {
      try {
        await promisify(execFile)(SECURITY, [
          'delete-generic-password',
          '-s',
          SERVICE,
          '-a',
          account,
        ]);
      } catch (error) {
        if ((error as { code?: unknown }).code === ITEM_NOT_FOUND) return;
        throw new Error('Could not delete from the macOS keychain', { cause: error });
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
export function memoryKeychain(): RemovableKeychain {
  const items = new Map<string, string>();
  return {
    get: async (account) => items.get(account),
    set: async (account, value) => {
      items.set(account, value);
    },
    delete: async (account) => {
      items.delete(account);
    },
  };
}

/**
 * The keychain for an engine started without the app. Windows and Linux have one only through
 * their apps (`AppKeychain`): elsewhere the engine starts, and only its secrets fail.
 */
export function systemKeychain(): Keychain {
  if (process.platform === 'darwin') return macosKeychain();
  const unsupported = async (): Promise<never> => {
    throw new Error('Secrets need the tippi app, which keeps their key');
  };
  return { get: unsupported, set: unsupported };
}
