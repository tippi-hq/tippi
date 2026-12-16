import type { Kysely } from 'kysely';

/** Standing goals (PRO-1), and what an inbox item is about, for goals and finding dedupe (PRO-3). */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable('goals')
    .addColumn('id', 'text', (c) => c.primaryKey())
    .addColumn('tenant_id', 'text', (c) => c.notNull())
    .addColumn('agent_id', 'text', (c) => c.notNull())
    .addColumn('text', 'text', (c) => c.notNull())
    .addColumn('status', 'text', (c) => c.notNull())
    .addColumn('created_at', 'bigint', (c) => c.notNull())
    .addColumn('updated_at', 'bigint', (c) => c.notNull())
    .execute();
  await db.schema
    .createIndex('goals_agent')
    .on('goals')
    .columns(['tenant_id', 'agent_id'])
    .execute();
  await db.schema.alterTable('inbox_items').addColumn('ref', 'text').execute();
  await db.schema
    .createIndex('inbox_items_ref')
    .on('inbox_items')
    .columns(['tenant_id', 'agent_id', 'ref'])
    .execute();
}
