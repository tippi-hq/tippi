import type { Kysely } from 'kysely';

/**
 * A reply's steps (tool calls, thoughts, plans) get their own column, in order with its text.
 * Tool steps stay readable from `parts` in replies written before; an older engine ignores this
 * column and still reads every message.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable('messages')
    .addColumn('steps', 'text', (c) => c.notNull().defaultTo('[]'))
    .execute();
}
