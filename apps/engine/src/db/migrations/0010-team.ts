import type { Kysely } from 'kysely';

/** Announcements one agent makes to the rest of the team (MA-1). */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable('announcements')
    .addColumn('id', 'text', (c) => c.primaryKey())
    .addColumn('tenant_id', 'text', (c) => c.notNull())
    .addColumn('agent_id', 'text', (c) => c.notNull())
    .addColumn('text', 'text', (c) => c.notNull())
    .addColumn('created_at', 'bigint', (c) => c.notNull())
    .execute();
  await db.schema
    .createIndex('announcements_tenant')
    .on('announcements')
    .columns(['tenant_id', 'created_at'])
    .execute();
}
