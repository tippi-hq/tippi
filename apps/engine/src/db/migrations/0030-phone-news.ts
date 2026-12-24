import type { Kysely } from 'kysely';

/**
 * How to wake a phone that has news waiting, and what it wants to hear of (APP-2). The key to wake it
 * is in the vault.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable('phones').addColumn('wake_secret_id', 'text').execute();
  await db.schema.alterTable('phones').addColumn('notify', 'text').execute();
}
