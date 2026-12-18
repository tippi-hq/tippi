import type { Kysely } from 'kysely';

/**
 * Undo of a delete puts a job back as it was, paused or not; and a replayed "run now" tool call
 * does not start a second run.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable('scheduled_jobs').addColumn('deleted_from', 'text').execute();
  await db.schema.alterTable('scheduled_jobs').addColumn('run_now_key', 'text').execute();
}
