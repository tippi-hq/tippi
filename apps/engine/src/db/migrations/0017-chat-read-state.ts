import { type Kysely, sql } from 'kysely';

/**
 * Read state moves from the web page's local storage into the engine, so the Mac menu bar and
 * every browser agree on which chats are unread (decided 2026-12-17). Existing chats start read.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable('sessions')
    .addColumn('seen_at', 'bigint', (c) => c.notNull().defaultTo(0))
    .execute();
  await sql`update sessions set seen_at = updated_at`.execute(db);
}
