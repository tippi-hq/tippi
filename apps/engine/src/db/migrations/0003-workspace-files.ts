import type { Kysely } from 'kysely';

/** Version history for workspace artifacts (WS-8). The bytes live in the workspace folder. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable('artifact_versions')
    .addColumn('id', 'text', (c) => c.primaryKey())
    .addColumn('tenant_id', 'text', (c) => c.notNull())
    .addColumn('workspace_id', 'text', (c) => c.notNull())
    .addColumn('path', 'text', (c) => c.notNull())
    .addColumn('version', 'integer', (c) => c.notNull())
    .addColumn('size', 'bigint', (c) => c.notNull())
    .addColumn('sha256', 'text', (c) => c.notNull())
    .addColumn('task_id', 'text')
    .addColumn('created_at', 'bigint', (c) => c.notNull())
    .execute();
  await db.schema
    .createIndex('artifact_versions_path')
    .on('artifact_versions')
    .columns(['workspace_id', 'path', 'version'])
    .unique()
    .execute();
  await db.schema
    .createIndex('artifact_versions_task')
    .on('artifact_versions')
    .columns(['task_id'])
    .execute();
}
