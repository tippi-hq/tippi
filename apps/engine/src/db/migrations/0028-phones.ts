import type { Kysely } from 'kysely';

/** Phones paired with this engine (APP-2, RLY-5). The secret shared with each is in the vault. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable('phones')
    .addColumn('tenant_id', 'text', (c) => c.notNull())
    .addColumn('device_id', 'text', (c) => c.notNull())
    .addColumn('name', 'text')
    .addColumn('secret_id', 'text', (c) => c.notNull())
    .addColumn('created_at', 'bigint', (c) => c.notNull())
    .addColumn('updated_at', 'bigint', (c) => c.notNull())
    .addPrimaryKeyConstraint('phones_pk', ['tenant_id', 'device_id'])
    .execute();
}
