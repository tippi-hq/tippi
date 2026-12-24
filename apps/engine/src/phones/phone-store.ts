import { DEFAULT_RELAY_URL, type Phone, RelayUrl } from '@tippi/protocol';
import { z } from 'zod';
import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';
import { parseJson } from '../db/json.js';
import { type Tx, transaction } from '../db/transaction.js';
import type { Vault } from '../secrets/vault.js';

const KEY = 'relay';
const StoredRelay = z.object({
  url: RelayUrl.default(DEFAULT_RELAY_URL),
  /** Vault entry with the key this engine signs in to the relay with. */
  identitySecretId: z.string().optional(),
  /** Phones unpaired here that the relay hasn't been told about yet. */
  leaving: z.array(z.string()).default([]),
});
type StoredRelay = z.infer<typeof StoredRelay>;

/** The relay setting, this engine's identity there, and the phones it is paired with. */
export class PhoneStore {
  constructor(
    private readonly db: Db,
    private readonly vault: Vault,
    private readonly clock: Clock,
    private readonly tenantId: string,
  ) {}

  async list(): Promise<Phone[]> {
    const rows = await this.db.kysely
      .selectFrom('phones')
      .select(['device_id', 'name', 'created_at'])
      .where('tenant_id', '=', this.tenantId)
      .orderBy('created_at')
      .execute();
    return rows.map((row) => ({ id: row.device_id, name: row.name, pairedAt: row.created_at }));
  }

  async relayUrl(): Promise<string> {
    return (await this.#relay()).url;
  }

  async setRelayUrl(url: string): Promise<void> {
    await transaction(this.db, (tx) => this.#changeRelay(tx, () => ({ url, leaving: [] })));
  }

  async leaving(): Promise<string[]> {
    return (await this.#relay()).leaving;
  }

  /** Ends a pairing here, and remembers to tell the relay. */
  async leave(deviceId: string): Promise<void> {
    await transaction(this.db, async (tx) => {
      await this.#forget(tx, deviceId);
      await this.#changeRelay(tx, (kept) => ({
        leaving: [...without(kept.leaving, deviceId), deviceId],
      }));
    });
  }

  /** The relay knows, or there is nothing left to tell it. */
  async left(deviceId: string): Promise<void> {
    await transaction(this.db, (tx) => this.#notLeaving(tx, deviceId));
  }

  /** The saved identity, or a new one from `create`, which is then kept. */
  async identity(create: () => Promise<string>): Promise<string> {
    const relay = await this.#relay();
    if (relay.identitySecretId) return this.vault.get(this.tenantId, relay.identitySecretId);
    const identity = await create();
    await transaction(this.db, async (tx) => {
      const identitySecretId = await this.vault.put(tx, this.tenantId, identity);
      await this.#changeRelay(tx, () => ({ identitySecretId }));
    });
    return identity;
  }

  async isPaired(deviceId: string): Promise<boolean> {
    return (await this.#secretId(this.db.kysely, deviceId)) !== undefined;
  }

  /** The secret shared with a phone, or undefined if it isn't paired. */
  async secret(deviceId: string): Promise<Uint8Array<ArrayBuffer> | undefined> {
    const secretId = await this.#secretId(this.db.kysely, deviceId);
    if (!secretId) return undefined;
    return new Uint8Array(Buffer.from(await this.vault.get(this.tenantId, secretId), 'base64url'));
  }

  /** Keeps a new pairing. A phone that pairs again keeps its name, with a new secret. */
  async pair(deviceId: string, secret: Uint8Array): Promise<void> {
    await transaction(this.db, async (tx) => {
      const now = this.clock.now();
      const before = await this.#secretId(tx.db, deviceId);
      const secretId = await this.vault.put(
        tx,
        this.tenantId,
        Buffer.from(secret).toString('base64url'),
      );
      await tx.db
        .insertInto('phones')
        .values({
          tenant_id: this.tenantId,
          device_id: deviceId,
          name: null,
          secret_id: secretId,
          created_at: now,
          updated_at: now,
        })
        .onConflict((conflict) =>
          conflict
            .columns(['tenant_id', 'device_id'])
            .doUpdateSet({ secret_id: secretId, updated_at: now }),
        )
        .execute();
      if (before) await this.vault.delete(tx, this.tenantId, before);
      // Paired again before the relay heard it had left: telling it now would end the new pairing.
      await this.#notLeaving(tx, deviceId);
    });
  }

  async rename(deviceId: string, name: string): Promise<void> {
    await this.db.kysely
      .updateTable('phones')
      .set({ name, updated_at: this.clock.now() })
      .where('tenant_id', '=', this.tenantId)
      .where('device_id', '=', deviceId)
      .execute();
  }

  async forget(deviceId: string): Promise<void> {
    await transaction(this.db, (tx) => this.#forget(tx, deviceId));
  }

  async #forget(tx: Tx, deviceId: string): Promise<void> {
    const secretId = await this.#secretId(tx.db, deviceId);
    if (!secretId) return;
    await tx.db
      .deleteFrom('phones')
      .where('tenant_id', '=', this.tenantId)
      .where('device_id', '=', deviceId)
      .execute();
    await this.vault.delete(tx, this.tenantId, secretId);
  }

  async #secretId(db: Db['kysely'], deviceId: string): Promise<string | undefined> {
    const row = await db
      .selectFrom('phones')
      .select('secret_id')
      .where('tenant_id', '=', this.tenantId)
      .where('device_id', '=', deviceId)
      .executeTakeFirst();
    return row?.secret_id;
  }

  async #relay(): Promise<StoredRelay> {
    const row = await this.db.kysely
      .selectFrom('settings')
      .select('value')
      .where('tenant_id', '=', this.tenantId)
      .where('key', '=', KEY)
      .executeTakeFirst();
    return row ? parseJson(StoredRelay, row.value, 'settings.relay') : StoredRelay.parse({});
  }

  #notLeaving(tx: Tx, deviceId: string): Promise<void> {
    return this.#changeRelay(tx, (kept) => ({ leaving: without(kept.leaving, deviceId) }));
  }

  async #changeRelay(tx: Tx, changeOf: (kept: StoredRelay) => Partial<StoredRelay>): Promise<void> {
    const now = this.clock.now();
    // Writing first locks the row, so two changes at once are made one after the other.
    const row = await tx.db
      .insertInto('settings')
      .values({ tenant_id: this.tenantId, key: KEY, value: '{}', updated_at: now })
      .onConflict((conflict) =>
        conflict.columns(['tenant_id', 'key']).doUpdateSet({ updated_at: now }),
      )
      .returning('value')
      .executeTakeFirstOrThrow();
    const kept = parseJson(StoredRelay, row.value, 'settings.relay');
    await tx.db
      .updateTable('settings')
      .set({ value: JSON.stringify({ ...kept, ...changeOf(kept) }) })
      .where('tenant_id', '=', this.tenantId)
      .where('key', '=', KEY)
      .execute();
  }
}

function without(ids: string[], gone: string): string[] {
  return ids.filter((id) => id !== gone);
}
