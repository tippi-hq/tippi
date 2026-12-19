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
    let reads = 0;
    const counted = {
      ...keychain,
      get: (account: string) => {
        reads++;
        return keychain.get(account);
      },
    };
    const vault = new Vault(db, counted, 'install', systemClock);
    // On a fresh install, two at once must not each make a key: one's secret would be lost.
    const ids = await Promise.all(
      ['first', 'second'].map((secret) => transaction(db, (tx) => vault.put(tx, 't1', secret))),
    );
    expect(reads).toBe(1);
    const reopened = new Vault(db, keychain, 'install', systemClock);
    expect(await Promise.all(ids.map((id) => reopened.get('t1', id)))).toEqual(['first', 'second']);
    await db.close();
  });
});
