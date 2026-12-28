import type { Kysely } from 'kysely';

/**
 * When a message became news in its chat, on the same scale as the chat's `seen_at`: the messages
 * past it are the ones the user hasn't seen (TP-345). Null for older messages, which count as seen.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable('messages').addColumn('news_at', 'bigint').execute();
}
