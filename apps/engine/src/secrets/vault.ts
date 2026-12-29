import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { Kysely } from 'kysely';
import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';
import type { Database } from '../db/schema.js';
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
  #key: Promise<Buffer | undefined> | undefined;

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
        ciphertext: seal(await this.#sealingKey(tx), `${tenantId}:${id}`, plaintext),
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
    const key = await this.#storedKey(this.db.kysely);
    if (!key) throw new Error('No master key that opens the saved secrets');
    return unseal(key, `${tenantId}:${id}`, row.ciphertext);
  }

  /** Put a new value in place of an entry's old one. */
  async replace(tx: Tx, tenantId: string, id: string, plaintext: string): Promise<void> {
    const updated = await tx.db
      .updateTable('secrets')
      .set({
        ciphertext: seal(await this.#sealingKey(tx), `${tenantId}:${id}`, plaintext),
        updated_at: this.clock.now(),
      })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id)
      .executeTakeFirst();
    if (updated.numUpdatedRows === 0n) throw new Error(`Secret ${id} not found`);
  }

  async delete(tx: Tx, tenantId: string, id: string): Promise<void> {
    await tx.db
      .deleteFrom('secrets')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id)
      .execute();
  }

  /** The master key to seal with: the stored one, or a new one if there is none to trust. */
  async #sealingKey(tx: Tx): Promise<Buffer> {
    for (;;) {
      const stored = await this.#storedKey(tx.db);
      if (stored) return stored;
      // Unless another caller got here first: then wait for theirs.
      if (!this.#key) {
        const made = this.#makeKey();
        this.#share(made);
        return made;
      }
    }
  }

  /**
   * The keychain's key, if it opens a saved secret. Any other is not ours to trust: every program
   * the user runs can put one in the login keychain, then open what is sealed with it. A new key
   * can take its place without losing anything, since it opened nothing.
   */
  async #storedKey(db: Kysely<Database>): Promise<Buffer | undefined> {
    if (this.#key) return this.#key;
    // Read before the shared load starts: a save waiting for that load holds SQLite's only
    // connection, so the load itself must not need the database.
    const secrets = await db
      .selectFrom('secrets')
      .select(['id', 'tenant_id', 'ciphertext'])
      .execute();
    if (!this.#key) this.#share(this.#loadKey(secrets));
    return this.#key;
  }

  /** Keeps a key for every caller, until it turns out there is none. */
  #share(key: Promise<Buffer | undefined>): void {
    const forget = () => {
      this.#key = undefined;
    };
    this.#key = key;
    key.then((found) => found ?? forget(), forget);
  }

  async #loadKey(secrets: SealedSecret[]): Promise<Buffer | undefined> {
    if (secrets.length === 0) return undefined;
    const stored = await this.keychain.get(this.keychainAccount);
    if (stored === undefined) return undefined;
    const key = Buffer.from(stored, 'base64url');
    return secrets.some((secret) => opens(key, secret)) ? key : undefined;
  }

  async #makeKey(): Promise<Buffer> {
    const key = randomBytes(32);
    await this.keychain.set(this.keychainAccount, key.toString('base64url'));
    return key;
  }
}

type SealedSecret = Pick<Database['secrets'], 'id' | 'tenant_id' | 'ciphertext'>;

function opens(key: Buffer, secret: SealedSecret): boolean {
  try {
    unseal(key, `${secret.tenant_id}:${secret.id}`, secret.ciphertext);
    return true;
  } catch {
    // Sealed with another key: the answer, not a failure.
    return false;
  }
}

function seal(key: Buffer, context: string, plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(context));
  const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return [FORMAT, iv, cipher.getAuthTag(), body]
    .map((part) => (typeof part === 'string' ? part : part.toString('base64url')))
    .join('.');
}

function unseal(key: Buffer, context: string, sealed: string): string {
  const [format, iv, tag, body] = sealed.split('.');
  if (format !== FORMAT || !iv || !tag || body === undefined) {
    throw new Error('Unknown secret format');
  }
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
  decipher.setAAD(Buffer.from(context));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([
    decipher.update(Buffer.from(body, 'base64url')),
    decipher.final(),
  ]).toString('utf8');
}
