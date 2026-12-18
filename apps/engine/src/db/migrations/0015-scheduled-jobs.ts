import type { Kysely } from 'kysely';

/**
 * Scheduled jobs (TP-248): one-time and repeating work set up in a chat. Each due run is a queue
 * job keyed by the scheduled job, so it fires once; the run itself is an ordinary task.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable('scheduled_jobs')
    .addColumn('id', 'text', (c) => c.primaryKey())
    .addColumn('tenant_id', 'text', (c) => c.notNull())
    .addColumn('workspace_id', 'text', (c) => c.notNull())
    .addColumn('agent_id', 'text', (c) => c.notNull())
    .addColumn('session_id', 'text', (c) => c.notNull())
    .addColumn('created_by', 'text')
    // The tool call that set it up, so a replayed call does not set it up twice.
    .addColumn('source_key', 'text', (c) => c.unique())
    .addColumn('name', 'text', (c) => c.notNull())
    .addColumn('instruction', 'text', (c) => c.notNull())
    .addColumn('rule', 'text', (c) => c.notNull())
    .addColumn('time_zone', 'text')
    .addColumn('if_missed', 'text', (c) => c.notNull())
    .addColumn('status', 'text', (c) => c.notNull())
    .addColumn('scope_cap', 'text')
    .addColumn('next_run_at', 'bigint')
    .addColumn('last_run', 'text')
    .addColumn('run_task_id', 'text')
    .addColumn('created_at', 'bigint', (c) => c.notNull())
    .addColumn('updated_at', 'bigint', (c) => c.notNull())
    .execute();
  await db.schema
    .createIndex('scheduled_jobs_session')
    .on('scheduled_jobs')
    .columns(['tenant_id', 'session_id'])
    .execute();
  await db.schema
    .createIndex('scheduled_jobs_agent')
    .on('scheduled_jobs')
    .columns(['tenant_id', 'agent_id'])
    .execute();
}
