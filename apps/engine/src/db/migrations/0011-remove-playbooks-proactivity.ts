import { type Kysely, sql } from 'kysely';

/** Task kinds of the removed features. Their unfinished tasks have no handler any more. */
const REMOVED_KINDS = ['playbook.run', 'playbook.step', 'agent.watch', 'agent.discover'];

/** Playbooks, proactivity and schedules are out of v1 (decided 2026-12-15). */
export async function up(db: Kysely<unknown>): Promise<void> {
  const removed = sql`(select id from tasks where kind in (${sql.join(REMOVED_KINDS)}))`;
  await sql`delete from jobs where task_id in ${removed}`.execute(db);
  await sql`update tasks set state = 'discarded', waiting_for = null
    where kind in (${sql.join(REMOVED_KINDS)})
    and state not in ('done', 'failed', 'expired', 'discarded')`.execute(db);
  for (const table of ['playbook_runs', 'playbooks', 'goals', 'schedules']) {
    await db.schema.dropTable(table).execute();
  }
}
