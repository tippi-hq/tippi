import type { Kysely } from 'kysely';

/**
 * Auto-archive (TP-246): each project archives chats left without activity for some days, on at
 * 30 days for every project, existing ones too. A chat counts its days from when it, or its
 * project, was last unarchived, so a chat brought back is not archived again at once.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable('projects')
    .addColumn('auto_archive', 'integer', (c) => c.notNull().defaultTo(1))
    .execute();
  await db.schema
    .alterTable('projects')
    .addColumn('auto_archive_days', 'integer', (c) => c.notNull().defaultTo(30))
    .execute();
  await db.schema.alterTable('sessions').addColumn('unarchived_at', 'bigint').execute();
  await db.schema.alterTable('projects').addColumn('unarchived_at', 'bigint').execute();
}
