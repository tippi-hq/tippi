import type { KeychainAnswerLine, KeychainRequestLine } from '@tippi/protocol';
import { newId } from '../ids.js';
import { log } from '../log.js';
import type { Keychain, RemovableKeychain } from './keychain.js';

type Request = { op: 'get'; account: string } | { op: 'set'; account: string; value: string };

/**
 * The Mac app's keychain, which holds the vault's master key (TP-272). The engine asks over
 * stdout and the app answers on stdin. The app's items trust only the app, so another program
 * (a sandboxed command running `security`, say) can't read them without the user's Allow.
 */
export class AppKeychain implements Keychain {
  readonly #waiting = new Map<
    string,
    { resolve: (value: string | undefined) => void; reject: (error: Error) => void }
  >();

  constructor(private readonly write: (line: KeychainRequestLine) => void) {}

  get(account: string): Promise<string | undefined> {
    return this.#ask({ op: 'get', account });
  }

  async set(account: string, value: string): Promise<void> {
    await this.#ask({ op: 'set', account, value });
  }

  /** The app's answer to one of our requests. */
  answer(line: KeychainAnswerLine): void {
    const waiting = this.#waiting.get(line.id);
    if (!waiting) return;
    this.#waiting.delete(line.id);
    if (line.error !== null) {
      waiting.reject(new Error(`The Mac app could not use the keychain: ${line.error}`));
    } else {
      waiting.resolve(line.value ?? undefined);
    }
  }

  #ask(request: Request): Promise<string | undefined> {
    const id = newId();
    return new Promise((resolve, reject) => {
      this.#waiting.set(id, { resolve, reject });
      this.write({ event: 'keychain', id, ...request });
    });
  }
}

/**
 * Keys in `to`, moving each one an older engine kept in `from` the first time it is asked for,
 * then deleting it there. The engine once stored its key through `security`, whose items any
 * program that runs `security` reads without asking. A different key in `from` is kept: an
 * engine without the app (development, or an older one) made it, and its secrets need it.
 */
export function movingFrom(from: RemovableKeychain, to: Keychain): Keychain {
  return {
    async get(account) {
      const value = await to.get(account);
      const old = await from.get(account);
      if (old === undefined) return value;
      if (value === undefined) await to.set(account, old);
      if (value === undefined || value === old) {
        await from.delete(account);
      } else {
        log.warn('keychain.two_keys', { account });
      }
      return value ?? old;
    },
    set: (account, value) => to.set(account, value),
  };
}
