import { FINAL_TASK_STATES, type PowerLine, WaitReason } from '@tippi/protocol';
import type { Db } from '../db/database.js';
import { parseJson } from '../db/json.js';
import type { EngineEvents } from '../events.js';
import { log } from '../log.js';
import { RETRY_JOB } from './runs.js';

/** Wake the Mac this long before a run is due, so the engine is up and on time. */
export const WAKE_LEAD_MS = 60_000;

/** When the Mac must next be awake for a run, and whether a run is going now. */
export async function powerNow(db: Db, tenantId: string): Promise<PowerLine> {
  const next = await db.kysely
    .selectFrom('scheduled_jobs')
    .select((eb) => eb.fn.min('next_run_at').as('at'))
    .where('tenant_id', '=', tenantId)
    .where('status', '=', 'active')
    .executeTakeFirst();
  const retry = await db.kysely
    .selectFrom('jobs')
    .select((eb) => eb.fn.min('run_at').as('at'))
    .where('tenant_id', '=', tenantId)
    .where('kind', '=', RETRY_JOB)
    .executeTakeFirst();
  const runs = await db.kysely
    .selectFrom('scheduled_jobs')
    .innerJoin('tasks', 'tasks.id', 'scheduled_jobs.run_task_id')
    .select(['tasks.state', 'tasks.waiting_for'])
    .where('scheduled_jobs.tenant_id', '=', tenantId)
    .where('tasks.state', 'not in', [...FINAL_TASK_STATES])
    .where('tasks.paused_at', 'is', null)
    .execute();
  const times = [next?.at, retry?.at].filter((at) => at != null).map(Number);
  return {
    event: 'power',
    wakeAt: times.length ? Math.min(...times) - WAKE_LEAD_MS : null,
    keepAwake: runs.some(atWork),
  };
}

/** A run waiting on the user may wait for days, so only one at work keeps the Mac awake. */
function atWork(run: { state: string; waiting_for: string | null }): boolean {
  if (run.state !== 'waiting' || run.waiting_for === null) return true;
  const { kind } = parseJson(WaitReason, run.waiting_for, 'tasks.waiting_for');
  return kind === 'until' || kind === 'child';
}

/**
 * Tell the Mac app about power as scheduled jobs and their runs change: once now, then each time
 * the answer is different. Returns a function that stops it.
 */
export function startPower(
  deps: { db: Db; events: EngineEvents },
  tenantId: string,
  deliver: (line: PowerLine) => void,
): () => void {
  let last = '';
  let pending = Promise.resolve();
  const check = () => {
    pending = pending
      .then(async () => {
        const line = await powerNow(deps.db, tenantId);
        const key = JSON.stringify(line);
        if (key === last) return;
        last = key;
        deliver(line);
      })
      .catch((error: unknown) => log.error('schedule.power_failed', error));
  };
  check();
  return deps.events.subscribe(({ tenantId: tenant, event }) => {
    if (tenant !== tenantId) return;
    if (event.type === 'scheduled-job') check();
    else if (event.type === 'task' && event.task.trigger.kind === 'schedule') check();
  });
}
