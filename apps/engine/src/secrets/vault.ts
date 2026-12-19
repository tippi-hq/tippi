import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';
import type { Tx } from '../db/transaction.js';
import { newId } from '../ids.js';
import type { Keychain } from './keychain.js';

const FORMAT = 'v1';

/**
 * Encrypted secrets (API keys, connector keys). Each is sealed with AES-256-GCM under a master
 * key held in the OS keychain, bound to its tenant and ID so ciphertexts can't be swapped.
 */
export class Vault {
  /** Read once, and shared by callers that ask meanwhile: each read may be a keychain prompt. */
  #key: Promise<Buffer> | undefined;

  constructor(
    private readonly db: Db,
    private readonly keychain: Keychain,
    private readonly keychainAccount: string,
    private readonly clock: Clock,
  ) {}

  async put(tx: Tx, tenantId: string, plaintext: string): Promise<string> {
    const id = newId();
    const now = this.clock.now();
    await tx.db
      .insertInto('secrets')
      .values({
        id,
        tenant_id: tenantId,
        ciphertext: await this.#seal(`${tenantId}:${id}`, plaintext),
        created_at: now,
        updated_at: now,
      })
      .execute();
    return id;
  }

  async get(tenantId: string, id: string): Promise<string> {
    const row = await this.db.kysely
      .selectFrom('secrets')
      .select('ciphertext')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id)
      .executeTakeFirst();
    if (!row) throw new Error(`Secret ${id} not found`);
    return this.#open(`${tenantId}:${id}`, row.ciphertext);
  }

  async delete(tx: Tx, tenantId: string, id: string): Promise<void> {
    await tx.db
      .deleteFrom('secrets')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id)
      .execute();
  }

  async #masterKey(): Promise<Buffer> {
    this.#key ??= this.#loadKey().catch((error: unknown) => {
      this.#key = undefined;
      throw error;
    });
    return this.#key;
  }

  async #loadKey(): Promise<Buffer> {
    const stored = await this.keychain.get(this.keychainAccount);
    let key: Buffer;
    if (stored) {
      key = Buffer.from(stored, 'base64url');
    } else {
      key = randomBytes(32);
      await this.keychain.set(this.keychainAccount, key.toString('base64url'));
    }
    if (key.length !== 32) throw new Error('Master key in the keychain is malformed');
    return key;
  }

  async #seal(context: string, plaintext: string): Promise<string> {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', await this.#masterKey(), iv);
    cipher.setAAD(Buffer.from(context));
    const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    return [FORMAT, iv, cipher.getAuthTag(), body]
      .map((part) => (typeof part === 'string' ? part : part.toString('base64url')))
      .join('.');
  }

  async #open(context: string, sealed: string): Promise<string> {
    const [format, iv, tag, body] = sealed.split('.');
    if (format !== FORMAT || !iv || !tag || body === undefined) {
      throw new Error('Unknown secret format');
    }
    const decipher = createDecipheriv(
      'aes-256-gcm',
      await this.#masterKey(),
      Buffer.from(iv, 'base64url'),
    );
    decipher.setAAD(Buffer.from(context));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([
      decipher.update(Buffer.from(body, 'base64url')),
      decipher.final(),
    ]).toString('utf8');
  }
}
