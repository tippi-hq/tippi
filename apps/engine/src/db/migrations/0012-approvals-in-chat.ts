import type { Kysely } from 'kysely';

/**
 * The inbox is out of v1: approvals are asked in the chat instead, and the trust ladder, shadow
 * week, per-agent budgets and monthly limits are gone (decided 2026-12-15).
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable('approvals')
    .addColumn('id', 'text', (c) => c.primaryKey())
    .addColumn('tenant_id', 'text', (c) => c.notNull())
    .addColumn('session_id', 'text', (c) => c.notNull())
    .addColumn('task_id', 'text', (c) => c.notNull())
    .addColumn('agent_id', 'text', (c) => c.notNull())
    .addColumn('action_key', 'text', (c) => c.notNull())
    .addColumn('action', 'text', (c) => c.notNull())
    .addColumn('status', 'text', (c) => c.notNull())
    .addColumn('created_at', 'bigint', (c) => c.notNull())
    .addColumn('decided_at', 'bigint')
    .execute();
  await db.schema
    .createIndex('approvals_session')
    .on('approvals')
    .columns(['tenant_id', 'session_id', 'created_at'])
    .execute();
  await db.schema
    .createIndex('approvals_task')
    .on('approvals')
    .columns(['task_id', 'action_key'])
    .execute();
  await db.schema.dropTable('inbox_items').execute();
  for (const column of ['authority', 'budget', 'monthly_limit', 'shadow_until']) {
    await db.schema.alterTable('agents').dropColumn(column).execute();
  }
}
