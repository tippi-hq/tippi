import type { Kysely } from 'kysely';

/** The inbox: approvals, things done, shadow reports, findings and digests (SAFE-1, PRO-2..4). */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable('inbox_items')
    .addColumn('id', 'text', (c) => c.primaryKey())
    .addColumn('tenant_id', 'text', (c) => c.notNull())
    .addColumn('agent_id', 'text')
    .addColumn('task_id', 'text')
    .addColumn('kind', 'text', (c) => c.notNull())
    .addColumn('title', 'text', (c) => c.notNull())
    .addColumn('body', 'text', (c) => c.notNull())
    .addColumn('why', 'text', (c) => c.notNull())
    .addColumn('evidence', 'text', (c) => c.notNull())
    .addColumn('action', 'text')
    .addColumn('action_key', 'text')
    .addColumn('status', 'text', (c) => c.notNull())
    .addColumn('urgent', 'integer', (c) => c.notNull())
    .addColumn('note', 'text')
    .addColumn('created_at', 'bigint', (c) => c.notNull())
    .addColumn('decided_at', 'bigint')
    .execute();
  await db.schema
    .createIndex('inbox_items_tenant')
    .on('inbox_items')
    .columns(['tenant_id', 'status', 'created_at'])
    .execute();
  await db.schema.createIndex('inbox_items_task').on('inbox_items').columns(['task_id']).execute();
}
