import type { Kysely } from 'kysely';

/** The ID a message was sent with, so that one sent again after a lost answer is known (APP-2). */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable('messages').addColumn('send_id', 'text').execute();
  await db.schema
    .createIndex('messages_send_id')
    .on('messages')
    .columns(['tenant_id', 'session_id', 'send_id'])
    .unique()
    .execute();
}
