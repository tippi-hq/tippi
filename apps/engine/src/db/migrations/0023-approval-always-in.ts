import type { Kysely } from 'kysely';

/** Where the user's Always on an approval holds: the chat or the whole project (TP-305). */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable('approvals').addColumn('always_in', 'text').execute();
}
