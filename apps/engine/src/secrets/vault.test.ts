import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { systemClock } from '../clock.js';
import { openDatabase } from '../db/database.js';
import { transaction } from '../db/transaction.js';
import { memoryKeychain } from './keychain.js';
import { Vault } from './vault.js';

describe('vault', () => {
  it('stores secrets encrypted and reads them back with the keychain key', async () => {
    const db = await openDatabase({
      kind: 'sqlite',
      path: join(mkdtempSync(join(tmpdir(), 'tippi-vault-')), 'e.db'),
    });
    const keychain = memoryKeychain();
    const vault = new Vault(db, keychain, 'install', systemClock);
    const id = await transaction(db, (tx) => vault.put(tx, 't1', 'sk-ant-secret'));
    const row = await db.kysely.selectFrom('secrets').selectAll().executeTakeFirstOrThrow();
    expect(row.ciphertext).not.toContain('sk-ant-secret');
    expect(await new Vault(db, keychain, 'install', systemClock).get('t1', id)).toBe(
      'sk-ant-secret',
    );
    // Since a restart, it hasn't read the master key yet.
    const restarted = new Vault(db, keychain, 'install', systemClock);
    await transaction(db, (tx) => restarted.replace(tx, 't1', id, 'sk-ant-newer'));
    expect(await vault.get('t1', id)).toBe('sk-ant-newer');
    await expect(
      transaction(db, (tx) => vault.replace(tx, 't2', id, 'sk-ant-other')),
    ).rejects.toThrow('not found');
    // Bound to its tenant: another tenant can't open it, nor can another master key.
    await expect(vault.get('t2', id)).rejects.toThrow();
    await expect(
      new Vault(db, memoryKeychain(), 'install', systemClock).get('t1', id),
    ).rejects.toThrow();
    await db.close();
  });

  it('reads or makes its master key once, however many secrets are used at once', async () => {
    const db = await openDatabase({
      kind: 'sqlite',
      path: join(mkdtempSync(join(tmpdir(), 'tippi-vault-')), 'e.db'),
    });
    const keychain = memoryKeychain();
    const used: string[] = [];
    const counted = {
      get: (account: string) => {
        used.push('read');
        return keychain.get(account);
      },
      set: (account: string, value: string) => {
        used.push('made');
        return keychain.set(account, value);
      },
    };
    const vault = new Vault(db, counted, 'install', systemClock);
    // On a fresh install, two at once must not each make a key: one's secret would be lost.
    const ids = await Promise.all(
      ['first', 'second'].map((secret) => transaction(db, (tx) => vault.put(tx, 't1', secret))),
    );
    expect(used).toEqual(['made']);
    const reopened = new Vault(db, counted, 'install', systemClock);
    expect(await Promise.all(ids.map((id) => reopened.get('t1', id)))).toEqual(['first', 'second']);
    expect(used).toEqual(['made', 'read']);
    // Reading and saving at once, before the key is loaded, must not wait for each other.
    const both = new Vault(db, counted, 'install', systemClock);
    const [first] = await Promise.all([
      both.get('t1', ids[0] ?? ''),
      transaction(db, (tx) => both.put(tx, 't1', 'third')),
    ]);
    expect(first).toBe('first');
    expect(used).toEqual(['made', 'read', 'read']);
    await db.close();
  });

  it('never seals a first secret with a key someone else put in the keychain', async () => {
    const db = await openDatabase({
      kind: 'sqlite',
      path: join(mkdtempSync(join(tmpdir(), 'tippi-vault-')), 'e.db'),
    });
    const planted = Buffer.alloc(32, 7).toString('base64url');
    const keychain = memoryKeychain();
    await keychain.set('install', planted);
    const first = await transaction(db, (tx) =>
      new Vault(db, keychain, 'install', systemClock).put(tx, 't1', 'first'),
    );
    expect(await keychain.get('install')).not.toBe(planted);
    // Nor a later one, when the real key was swapped for it: saved secrets just don't open.
    const real = (await keychain.get('install')) ?? '';
    await keychain.set('install', planted);
    const swapped = new Vault(db, keychain, 'install', systemClock);
    await expect(swapped.get('t1', first)).rejects.toThrow('No master key');
    expect(await keychain.get('install')).toBe(planted);
    await keychain.set('install', real);
    // A key that opens a saved secret is kept.
    const next = new Vault(db, keychain, 'install', systemClock);
    const second = await transaction(db, (tx) => next.put(tx, 't1', 'second'));
    const reopened = new Vault(db, keychain, 'install', systemClock);
    expect(await reopened.get('t1', first)).toBe('first');
    expect(await reopened.get('t1', second)).toBe('second');

    await keychain.set('install', planted);
    // A read waiting for the keychain when the save starts fails, without failing the save.
    const asked = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    const slow = {
      ...keychain,
      get: async (account: string) => {
        asked.resolve();
        await answer.promise;
        return keychain.get(account);
      },
    };
    const recovering = new Vault(db, slow, 'install', systemClock);
    const reading = expect(recovering.get('t1', first)).rejects.toThrow('No master key');
    await asked.promise;
    const third = await transaction(db, (tx) => {
      const saving = recovering.put(tx, 't1', 'third');
      setImmediate(answer.resolve);
      return saving;
    });
    await reading;
    expect(await keychain.get('install')).not.toBe(planted);
    expect(await new Vault(db, keychain, 'install', systemClock).get('t1', third)).toBe('third');
    await db.close();
  });
});
