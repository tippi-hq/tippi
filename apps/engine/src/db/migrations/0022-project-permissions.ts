import type { Kysely } from 'kysely';

/**
 * Answers that hold for a whole project: Always in this project, for irreversible browser actions
 * on one site (TP-301). Only allows are kept; a Deny there answers the one call.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable('project_permissions')
    .addColumn('id', 'text', (c) => c.primaryKey())
    .addColumn('tenant_id', 'text', (c) => c.notNull())
    .addColumn('project_id', 'text', (c) => c.notNull())
    .addColumn('scope_key', 'text', (c) => c.notNull())
    .addColumn('label', 'text', (c) => c.notNull())
    .addColumn('created_at', 'bigint', (c) => c.notNull())
    .execute();
  await db.schema
    .createIndex('project_permissions_scope')
    .on('project_permissions')
    .columns(['tenant_id', 'project_id', 'scope_key'])
    .unique()
    .execute();
}
