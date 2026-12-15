import type { Kysely } from 'kysely';

/**
 * Playbooks and their runs (PB-1..PB-6). Schedules live in the shared `schedules` table, named
 * `playbook:<id>`. A run is a task; its row snapshots the document it follows.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable('playbooks')
    .addColumn('id', 'text', (c) => c.primaryKey())
    .addColumn('tenant_id', 'text', (c) => c.notNull())
    .addColumn('agent_id', 'text', (c) => c.notNull())
    .addColumn('title', 'text', (c) => c.notNull())
    .addColumn('document', 'text', (c) => c.notNull())
    .addColumn('triggers', 'text', (c) => c.notNull())
    .addColumn('enabled', 'integer', (c) => c.notNull())
    .addColumn('created_at', 'bigint', (c) => c.notNull())
    .addColumn('updated_at', 'bigint', (c) => c.notNull())
    .execute();
  await db.schema
    .createIndex('playbooks_tenant')
    .on('playbooks')
    .columns(['tenant_id', 'agent_id'])
    .execute();

  await db.schema
    .createTable('playbook_runs')
    .addColumn('task_id', 'text', (c) => c.primaryKey())
    .addColumn('tenant_id', 'text', (c) => c.notNull())
    .addColumn('playbook_id', 'text', (c) => c.notNull())
    .addColumn('title', 'text', (c) => c.notNull())
    .addColumn('document', 'text', (c) => c.notNull())
    .addColumn('event', 'text')
    .addColumn('output', 'text')
    .addColumn('created_at', 'bigint', (c) => c.notNull())
    .addColumn('updated_at', 'bigint', (c) => c.notNull())
    .execute();
  await db.schema
    .createIndex('playbook_runs_playbook')
    .on('playbook_runs')
    .columns(['tenant_id', 'playbook_id', 'created_at'])
    .execute();
}
