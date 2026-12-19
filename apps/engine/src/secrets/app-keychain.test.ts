import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KeychainRequestLine } from '@tippi/protocol';
import { describe, expect, it } from 'vitest';
import { systemClock } from '../clock.js';
import { openDatabase } from '../db/database.js';
import { transaction } from '../db/transaction.js';
import { AppKeychain, movingFrom } from './app-keychain.js';
import { memoryKeychain } from './keychain.js';
import { Vault } from './vault.js';

/** An app keychain wired to a stand-in for the Mac app, which keeps its items in memory. */
function withApp() {
  const items = new Map<string, string>();
  const requests: KeychainRequestLine[] = [];
  const keychain: AppKeychain = new AppKeychain((line) => {
    const request = KeychainRequestLine.parse(line);
    requests.push(request);
    if (request.op === 'set') items.set(request.account, request.value);
    const value = request.op === 'get' ? (items.get(request.account) ?? null) : null;
    queueMicrotask(() =>
      keychain.answer({ event: 'keychain', id: request.id, value, error: null }),
    );
  });
  return { keychain, items, requests };
}

describe('the Mac app’s keychain', () => {
  it('reads and stores master keys by asking the app', async () => {
    const { keychain, items, requests } = withApp();
    expect(await keychain.get('vault-A')).toBeUndefined();
    await keychain.set('vault-A', 'key_1');
    expect(await keychain.get('vault-A')).toBe('key_1');
    expect(items.get('vault-A')).toBe('key_1');
    expect(requests.map((each) => each.op)).toEqual(['get', 'set', 'get']);
  });

  it('fails a request the app could not carry out, and ignores answers it did not ask for', async () => {
    const keychain = new AppKeychain((line) =>
      queueMicrotask(() => {
        keychain.answer({ event: 'keychain', id: 'someone-else', value: 'stolen', error: null });
        keychain.answer({ event: 'keychain', id: line.id, value: null, error: 'User canceled' });
      }),
    );
    await expect(keychain.get('vault-A')).rejects.toThrow('User canceled');
  });

  it('moves the key an older engine kept through `security`, so its secrets still open', async () => {
    const db = await openDatabase({
      kind: 'sqlite',
      path: join(mkdtempSync(join(tmpdir(), 'tippi-keychain-')), 'e.db'),
    });
    const old = memoryKeychain();
    const id = await transaction(db, (tx) =>
      new Vault(db, old, 'vault-install', systemClock).put(tx, 't1', 'sk-secret'),
    );
    const app = withApp();
    const upgraded = new Vault(db, movingFrom(old, app.keychain), 'vault-install', systemClock);
    expect(await upgraded.get('t1', id)).toBe('sk-secret');
    // Only the app holds it now: nothing reads it through `security` any more.
    expect(app.items.has('vault-install')).toBe(true);
    expect(await old.get('vault-install')).toBeUndefined();
    // And the next engine finds it there.
    const next = new Vault(db, movingFrom(old, app.keychain), 'vault-install', systemClock);
    expect(await next.get('t1', id)).toBe('sk-secret');
    await db.close();
  });

  it('deletes an old copy left by a move that stopped halfway, keeping the app’s key', async () => {
    const old = memoryKeychain();
    await old.set('vault-A', 'key_1');
    const app = withApp();
    app.items.set('vault-A', 'key_1');
    expect(await movingFrom(old, app.keychain).get('vault-A')).toBe('key_1');
    expect(await old.get('vault-A')).toBeUndefined();
  });

  it('keeps a different key an engine without the app made, since its secrets need it', async () => {
    const old = memoryKeychain();
    await old.set('vault-A', 'key_made_in_development');
    const app = withApp();
    app.items.set('vault-A', 'key_1');
    expect(await movingFrom(old, app.keychain).get('vault-A')).toBe('key_1');
    expect(await old.get('vault-A')).toBe('key_made_in_development');
  });
});
