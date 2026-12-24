import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';
import Secret from 'gi://Secret?version=1';
import type { KeychainAnswerLine, KeychainRequestLine } from '@tippi/protocol';
import { callBus, readText, writeText } from './gio.js';
import { DATA_FOLDER } from './paths.js';

Gio._promisify(Secret, 'password_lookup', 'password_lookup_finish');
Gio._promisify(Secret, 'password_store', 'password_store_finish');

const SCHEMA = Secret.Schema.new('dev.tippi.vault', Secret.SchemaFlags.NONE, {
  account: Secret.SchemaAttributeType.STRING,
});
const FOLDER = `${DATA_FOLDER}/keys`;

/**
 * The engine's master keys, in the desktop's keyring (GNOME Keyring, KWallet). A desktop without
 * one gets a file only the user can read, in tippi's data folder, which the agents' sandbox hides.
 *
 * A note is kept of which keys the keyring holds. Without it, a keyring the user didn't unlock
 * would look like a missing key, and the engine would make a new one and lose every secret.
 */
export function answerKeychain(request: KeychainRequestLine): Promise<KeychainAnswerLine> {
  // One at a time, so a read never overtakes the write before it.
  const answer = last.then(() => handle(request));
  last = answer;
  return answer;
}

let last: Promise<unknown> = Promise.resolve();

async function handle(request: KeychainRequestLine): Promise<KeychainAnswerLine> {
  const answer = { event: 'keychain', id: request.id, value: null, error: null } as const;
  try {
    if (request.op === 'get') return { ...answer, value: await get(request.account) };
    await set(request.account, request.value);
    return answer;
  } catch (error) {
    return { ...answer, error: error instanceof Error ? error.message : 'The keyring failed' };
  }
}

const keyFile = (account: string) => `${FOLDER}/${account}.key`;
const keyringNote = (account: string) => `${FOLDER}/${account}.in-keyring`;

async function get(account: string): Promise<string | null> {
  const kept = readText(keyFile(account));
  if (kept !== undefined) return kept;
  if (!(await hasKeyring())) {
    if (readText(keyringNote(account)) === undefined) return null;
    throw new Error('Your secrets are locked with a key in your keyring, which isn’t running');
  }
  const value = await Secret.password_lookup(SCHEMA, { account }, null);
  if (value === null && readText(keyringNote(account)) !== undefined) {
    throw new Error('Unlock your keyring so tippi can read its key');
  }
  return value;
}

async function set(account: string, value: string): Promise<void> {
  if (!(await hasKeyring())) {
    writeText(keyFile(account), value, 0o600);
    return;
  }
  const label = 'tippi: the key to your agents’ secrets';
  await Secret.password_store(SCHEMA, { account }, Secret.COLLECTION_DEFAULT, label, value, null);
  writeText(keyringNote(account), '', 0o600);
}

/** Whether a keyring runs, or would start when asked. */
async function hasKeyring(): Promise<boolean> {
  const name = 'org.freedesktop.secrets';
  const bus = ['org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus'] as const;
  try {
    const session = Gio.bus_get_sync(Gio.BusType.SESSION, null);
    for (const method of ['ListNames', 'ListActivatableNames']) {
      const [names] = (await callBus(session, [...bus, method])).deepUnpack<[string[]]>();
      if (names.includes(name)) return true;
    }
  } catch (error) {
    if (!(error instanceof GLib.Error)) throw error;
    // No session bus: a bare window manager started without one.
  }
  return false;
}
