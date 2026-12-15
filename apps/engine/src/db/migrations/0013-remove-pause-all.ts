import { type Kysely, sql } from 'kysely';

/**
 * The "pause all agents" switch is out of v1 (decided 2026-12-15). Tasks it held have no job
 * left to run them, so if it was on they are discarded: their replies show as stopped, with Retry.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`update tasks set state = 'discarded', waiting_for = null
    where state not in ('done', 'failed', 'expired', 'discarded')
    and tenant_id in (select tenant_id from settings where key = 'agents.paused' and value = 'true')
    and id not in (select task_id from jobs where task_id is not null)`.execute(db);
  await sql`delete from settings where key = 'agents.paused'`.execute(db);
}
