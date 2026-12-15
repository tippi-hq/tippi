import { CronExpressionParser } from 'cron-parser';
import { z } from 'zod';
import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';
import { parseJson } from '../db/json.js';
import { type Tx, transaction } from '../db/transaction.js';
import { newId } from '../ids.js';
import { log } from '../log.js';
import { JobPayload, LANES } from './job.js';
import type { Queue } from './queue.js';

/** What a schedule enqueues on each run. */
export const ScheduleTarget = z.object({ lane: z.enum(LANES), payload: JobPayload });
export type ScheduleTarget = z.infer<typeof ScheduleTarget>;

export interface NewSchedule {
  tenantId: string;
  agentId?: string | null;
  name: string;
  cron: string;
  timeZone: string;
  target: ScheduleTarget;
}

/** Next fire time strictly after `after`, in the schedule's time zone. Throws on a bad expression. */
export function nextRunAt(cron: string, timeZone: string, after: number): number {
  return CronExpressionParser.parse(cron, { currentDate: after, tz: timeZone }).next().getTime();
}

/** The next `count` fire times after `after`, for previews. Throws on a bad expression. */
export function upcomingRuns(
  cron: string,
  timeZone: string,
  after: number,
  count: number,
): number[] {
  const runs: number[] = [];
  let from = after;
  for (let i = 0; i < count; i++) {
    from = nextRunAt(cron, timeZone, from);
    runs.push(from);
  }
  return runs;
}

const MAX_IDLE_MS = 1000;

export class Scheduler {
  readonly #stop = new AbortController();
  #loop: Promise<void> | undefined;

  constructor(
    private readonly db: Db,
    private readonly queue: Queue,
    private readonly clock: Clock,
  ) {}

  async create(tx: Tx, schedule: NewSchedule): Promise<string> {
    const id = newId();
    const now = this.clock.now();
    await tx.db
      .insertInto('schedules')
      .values({
        id,
        tenant_id: schedule.tenantId,
        agent_id: schedule.agentId ?? null,
        name: schedule.name,
        cron: schedule.cron,
        time_zone: schedule.timeZone,
        next_run_at: nextRunAt(schedule.cron, schedule.timeZone, now),
        target: JSON.stringify(schedule.target),
        enabled: 1,
        last_run_at: null,
        created_at: now,
        updated_at: now,
      })
      .execute();
    return id;
  }

  /** Delete every schedule a feature created under `name`. */
  async removeNamed(tx: Tx, tenantId: string, name: string): Promise<void> {
    await tx.db
      .deleteFrom('schedules')
      .where('tenant_id', '=', tenantId)
      .where('name', '=', name)
      .execute();
  }

  /**
   * Fire every due schedule once. The job insert and the advance of next_run_at share a
   * transaction, so each run fires exactly once. The next run is computed from now, so
   * after downtime missed ticks collapse into a single run.
   */
  async tick(): Promise<number> {
    const now = this.clock.now();
    return transaction(this.db, async (tx) => {
      let due = tx.db
        .selectFrom('schedules')
        .selectAll()
        .where('enabled', '=', 1)
        .where('next_run_at', '<=', now)
        .orderBy('next_run_at')
        .limit(100);
      if (this.db.kind === 'postgres') due = due.forUpdate().skipLocked();
      const rows = await due.execute();
      for (const row of rows) {
        const target = parseJson(ScheduleTarget, row.target, 'schedules.target');
        await this.queue.enqueue(tx, {
          tenantId: row.tenant_id,
          agentId: row.agent_id,
          lane: target.lane,
          kind: 'cron',
          dedupeKey: `cron:${row.id}:${row.next_run_at}`,
          payload: { ...target.payload, scheduleId: row.id, scheduledFor: Number(row.next_run_at) },
        });
        await tx.db
          .updateTable('schedules')
          .set({
            next_run_at: nextRunAt(row.cron, row.time_zone, now),
            last_run_at: now,
            updated_at: now,
          })
          .where('id', '=', row.id)
          .execute();
      }
      return rows.length;
    });
  }

  start(): void {
    this.#loop ??= this.#run();
  }

  async stop(): Promise<void> {
    this.#stop.abort();
    await this.#loop;
  }

  async #run(): Promise<void> {
    while (!this.#stop.signal.aborted) {
      await this.tick().catch((error: unknown) => log.error('scheduler.tick_failed', error));
      const next = await this.db.kysely
        .selectFrom('schedules')
        .select((eb) => eb.fn.min('next_run_at').as('next'))
        .where('enabled', '=', 1)
        .executeTakeFirst()
        .catch(() => undefined);
      const wait =
        next?.next == null ? MAX_IDLE_MS : Math.max(0, Number(next.next) - this.clock.now());
      await this.queue.wake.wait('system', Math.min(MAX_IDLE_MS, wait), this.#stop.signal);
    }
  }
}
