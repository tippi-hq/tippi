import type { Kysely } from 'kysely';

/** An archived chat is hidden from the apps' lists and takes no new messages (TP-279). */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable('sessions').addColumn('archived_at', 'bigint').execute();
}
