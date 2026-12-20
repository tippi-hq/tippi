import {
  type IfMissed,
  LastRun,
  type RunState,
  type ScheduledJob,
  ScheduledJobStatus,
  ScheduleRule,
  Scope,
  TaskState,
} from '@tippi/protocol';
import { z } from 'zod';
import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';
import { parseJson } from '../db/json.js';
import type { ScheduledJobRow } from '../db/schema.js';
import type { Tx } from '../db/transaction.js';
import type { EngineEvents } from '../events.js';
import { newId } from '../ids.js';
import type { Queue } from '../queue/queue.js';
import { nextRuns } from './rule.js';

/** The queue job that fires a scheduled job's next run. One per job, by this key. */
export const fireKey = (jobId: string) => `schedule:${jobId}`;
export const FIRE_JOB = 'cron';

export const FirePayload = z.object({ scheduledJobId: z.string(), dueAt: z.number() });

const IfMissedSchema = z.enum(['run', 'skip']);
/** What is stored of the latest run; whether it is running or waiting comes from its task. */
export const StoredLastRun = LastRun.extend({
  state: z.enum(['started', 'retrying', 'finished', 'failed', 'skipped', 'stopped']),
});
export type StoredLastRun = z.infer<typeof StoredLastRun>;

export interface StoredJob {
  id: string;
  tenantId: string;
  projectId: string;
  agentId: string;
  sessionId: string;
  createdBy: string | null;
  name: string;
  instruction: string;
  rule: ScheduleRule;
  timeZone: string | null;
  ifMissed: IfMissed;
  status: ScheduledJobStatus;
  scopeCap: Scope | null;
  nextRunAt: number | null;
  lastRun: StoredLastRun | null;
  runTaskId: string | null;
  deletedFrom: ScheduledJobStatus | null;
  runNowKey: string | null;
  /** Paused because its project was archived: unarchiving resumes it. */
  pausedByArchive: boolean;
  createdAt: number;
  updatedAt: number;
}

function jobFromRow(row: ScheduledJobRow): StoredJob {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    projectId: row.project_id,
    agentId: row.agent_id,
    sessionId: row.session_id,
    createdBy: row.created_by,
    name: row.name,
    instruction: row.instruction,
    rule: parseJson(ScheduleRule, row.rule, 'scheduled_jobs.rule'),
    timeZone: row.time_zone,
    ifMissed: IfMissedSchema.parse(row.if_missed),
    status: ScheduledJobStatus.parse(row.status),
    scopeCap:
      row.scope_cap === null ? null : parseJson(Scope, row.scope_cap, 'scheduled_jobs.scope_cap'),
    nextRunAt: row.next_run_at === null ? null : Number(row.next_run_at),
    lastRun:
      row.last_run === null
        ? null
        : parseJson(StoredLastRun, row.last_run, 'scheduled_jobs.last_run'),
    runTaskId: row.run_task_id,
    deletedFrom: row.deleted_from === null ? null : ScheduledJobStatus.parse(row.deleted_from),
    runNowKey: row.run_now_key,
    pausedByArchive: row.paused_by_archive === 1,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export interface NewScheduledJob {
  tenantId: string;
  projectId: string;
  agentId: string;
  sessionId: string;
  createdBy: string | null;
  sourceKey: string | null;
  name: string;
  instruction: string;
  rule: ScheduleRule;
  timeZone: string | null;
  ifMissed: IfMissed;
  scopeCap: Scope | null;
}

export type JobChange = Partial<
  Pick<
    StoredJob,
    | 'agentId'
    | 'sessionId'
    | 'name'
    | 'instruction'
    | 'rule'
    | 'timeZone'
    | 'ifMissed'
    | 'status'
    | 'scopeCap'
    | 'nextRunAt'
    | 'lastRun'
    | 'runTaskId'
    | 'deletedFrom'
    | 'runNowKey'
    | 'pausedByArchive'
  >
>;

export interface JobStoreDeps {
  db: Db;
  clock: Clock;
  queue: Queue;
  events: EngineEvents;
  /** The zone jobs that pin none follow: the machine's, as it is now. */
  zone(): string;
}

/** The runs a stored state and its task's state add up to. */
function runState(stored: StoredLastRun, taskState: string | null): RunState {
  if (stored.state !== 'started') return stored.state;
  const state = taskState === null ? undefined : TaskState.parse(taskState);
  if (state === 'waiting') return 'waiting';
  // A run whose task ended is settled by the task's end hook in the same transaction, so this is
  // only seen for a moment, if at all.
  return 'running';
}

/** Scheduled jobs: persistence, their next-run queue job, and the API's view of them. */
export class JobStore {
  constructor(private readonly deps: JobStoreDeps) {}

  /** The zone a job's times are worked out in. */
  zoneOf(job: Pick<StoredJob, 'timeZone'>): string {
    return job.timeZone ?? this.deps.zone();
  }

  /** The next run after `after`, or null when there is none. */
  nextAfter(job: Pick<StoredJob, 'rule' | 'timeZone'>, after: number): number | null {
    return nextRuns(job.rule, this.zoneOf(job), after, 1)[0] ?? null;
  }

  async create(tx: Tx, job: NewScheduledJob): Promise<StoredJob> {
    const now = this.deps.clock.now();
    const row: ScheduledJobRow = {
      id: newId(),
      tenant_id: job.tenantId,
      project_id: job.projectId,
      agent_id: job.agentId,
      session_id: job.sessionId,
      created_by: job.createdBy,
      source_key: job.sourceKey,
      name: job.name,
      instruction: job.instruction,
      rule: JSON.stringify(job.rule),
      time_zone: job.timeZone,
      if_missed: job.ifMissed,
      status: 'active',
      scope_cap: job.scopeCap && JSON.stringify(job.scopeCap),
      next_run_at: null,
      last_run: null,
      run_task_id: null,
      deleted_from: null,
      run_now_key: null,
      paused_by_archive: 0,
      created_at: now,
      updated_at: now,
    };
    await tx.db.insertInto('scheduled_jobs').values(row).execute();
    const created = jobFromRow(row);
    return this.update(tx, created, { nextRunAt: this.nextAfter(created, now) });
  }

  async bySourceKey(tx: Tx, key: string): Promise<StoredJob | undefined> {
    const row = await tx.db
      .selectFrom('scheduled_jobs')
      .selectAll()
      .where('source_key', '=', key)
      .executeTakeFirst();
    return row && jobFromRow(row);
  }

  async get(tenantId: string, id: string, tx?: Tx): Promise<StoredJob | undefined> {
    const row = await (tx?.db ?? this.deps.db.kysely)
      .selectFrom('scheduled_jobs')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id)
      .executeTakeFirst();
    return row && jobFromRow(row);
  }

  /**
   * A deleted chat's jobs go with it, for good: no Undo brings one back to post in a chat that is
   * gone. The apps see each one deleted; a run already firing finds no job and does nothing.
   */
  async removeForSession(tx: Tx, tenantId: string, sessionId: string): Promise<void> {
    const rows = await tx.db
      .selectFrom('scheduled_jobs')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', sessionId)
      .execute();
    for (const { id } of rows) {
      const job = await this.lock(tx, tenantId, id);
      if (job) await this.update(tx, job, { status: 'deleted', nextRunAt: null });
    }
    await tx.db
      .deleteFrom('scheduled_jobs')
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', sessionId)
      .execute();
  }

  /** Read a job and hold its row until the transaction ends, so changes and firings serialise. */
  async lock(tx: Tx, tenantId: string, id: string): Promise<StoredJob | undefined> {
    let query = tx.db
      .selectFrom('scheduled_jobs')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id);
    if (this.deps.db.kind === 'postgres') query = query.forUpdate();
    const row = await query.executeTakeFirst();
    return row && jobFromRow(row);
  }

  /** Apply a change, keep the next-run queue job in step with it, and publish the result. */
  async update(tx: Tx, job: StoredJob, change: JobChange): Promise<StoredJob> {
    const updated: StoredJob = { ...job, ...change, updatedAt: this.deps.clock.now() };
    await tx.db
      .updateTable('scheduled_jobs')
      .set({
        agent_id: updated.agentId,
        session_id: updated.sessionId,
        name: updated.name,
        instruction: updated.instruction,
        rule: JSON.stringify(updated.rule),
        time_zone: updated.timeZone,
        if_missed: updated.ifMissed,
        status: updated.status,
        scope_cap: updated.scopeCap && JSON.stringify(updated.scopeCap),
        next_run_at: updated.nextRunAt,
        last_run: updated.lastRun && JSON.stringify(updated.lastRun),
        run_task_id: updated.runTaskId,
        deleted_from: updated.deletedFrom,
        run_now_key: updated.runNowKey,
        paused_by_archive: updated.pausedByArchive ? 1 : 0,
        updated_at: updated.updatedAt,
      })
      .where('id', '=', job.id)
      .execute();
    if (updated.nextRunAt !== job.nextRunAt || updated.status !== job.status) {
      await this.reschedule(tx, updated);
    }
    await this.publish(tx, updated);
    return updated;
  }

  /**
   * One unleased queue job fires the next run. A job already leased is firing now and holds the
   * dedupe key, so nothing is queued here: its handler queues the run once it sees the change.
   */
  async reschedule(tx: Tx, job: StoredJob): Promise<void> {
    await tx.db
      .deleteFrom('jobs')
      .where('dedupe_key', '=', fireKey(job.id))
      .where('lease_owner', 'is', null)
      .execute();
    if (job.status !== 'active' || job.nextRunAt === null) return;
    await this.deps.queue.enqueue(
      tx,
      {
        tenantId: job.tenantId,
        lane: 'system',
        kind: FIRE_JOB,
        agentId: job.agentId,
        runAt: job.nextRunAt,
        dedupeKey: fireKey(job.id),
        payload: { scheduledJobId: job.id, dueAt: job.nextRunAt },
      },
      { advance: true },
    );
  }

  async list(
    tenantId: string,
    filter: { agentId?: string; sessionId?: string; projectId?: string; finished?: boolean } = {},
  ): Promise<ScheduledJob[]> {
    let select = this.#select()
      .where('scheduled_jobs.tenant_id', '=', tenantId)
      .where('scheduled_jobs.status', '!=', 'deleted')
      .orderBy('scheduled_jobs.created_at');
    if (!filter.finished) select = select.where('scheduled_jobs.status', '!=', 'finished');
    if (filter.agentId) select = select.where('scheduled_jobs.agent_id', '=', filter.agentId);
    if (filter.sessionId) select = select.where('scheduled_jobs.session_id', '=', filter.sessionId);
    if (filter.projectId) select = select.where('scheduled_jobs.project_id', '=', filter.projectId);
    return Promise.all((await select.execute()).map((row) => this.#view(row)));
  }

  /** A project's jobs that aren't deleted, each locked like `lock`. */
  async ofProject(tx: Tx, tenantId: string, projectId: string): Promise<StoredJob[]> {
    let query = tx.db
      .selectFrom('scheduled_jobs')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('project_id', '=', projectId)
      .where('status', '!=', 'deleted');
    if (this.deps.db.kind === 'postgres') query = query.forUpdate();
    return (await query.execute()).map(jobFromRow);
  }

  /** Every job the zone change moves: active, following the machine's zone. */
  async floating(tx: Tx): Promise<StoredJob[]> {
    const rows = await tx.db
      .selectFrom('scheduled_jobs')
      .selectAll()
      .where('status', '=', 'active')
      .where('time_zone', 'is', null)
      .where('next_run_at', 'is not', null)
      .execute();
    return rows.map(jobFromRow);
  }

  async view(tenantId: string, id: string, tx?: Tx): Promise<ScheduledJob | undefined> {
    const row = await this.#select(tx)
      .where('scheduled_jobs.tenant_id', '=', tenantId)
      .where('scheduled_jobs.id', '=', id)
      .executeTakeFirst();
    return row && this.#view(row);
  }

  /** Publish the job once the transaction commits, so open chats update its card and lists. */
  async publish(tx: Tx, job: StoredJob): Promise<void> {
    const view = await this.view(job.tenantId, job.id, tx);
    if (!view) return;
    tx.afterCommit(() =>
      this.deps.events.emit({
        tenantId: job.tenantId,
        event: { type: 'scheduled-job', job: view },
      }),
    );
  }

  #select(tx?: Tx) {
    return (tx?.db ?? this.deps.db.kysely)
      .selectFrom('scheduled_jobs')
      .leftJoin('tasks', 'tasks.id', 'scheduled_jobs.run_task_id')
      .leftJoin('agents', 'agents.id', 'scheduled_jobs.agent_id')
      .selectAll('scheduled_jobs')
      .select(['tasks.state as task_state', 'agents.access as agent_access']);
  }

  async #view(
    row: ScheduledJobRow & { task_state: string | null; agent_access: string | null },
  ): Promise<ScheduledJob> {
    const job = jobFromRow(row);
    const upcoming =
      job.status === 'active' && job.nextRunAt !== null
        ? [job.nextRunAt, ...nextRuns(job.rule, this.zoneOf(job), job.nextRunAt, 2)]
        : [];
    const access =
      row.agent_access === null
        ? []
        : parseJson(Scope.pick({ connectors: true }), row.agent_access, 'agents.access').connectors;
    return {
      id: job.id,
      projectId: job.projectId,
      agentId: job.agentId,
      sessionId: job.sessionId,
      createdBy: job.createdBy,
      name: job.name,
      instruction: job.instruction,
      rule: job.rule,
      timeZone: job.timeZone,
      ifMissed: job.ifMissed,
      status: job.status,
      nextRuns: upcoming,
      lastRun: job.lastRun && { ...job.lastRun, state: runState(job.lastRun, row.task_state) },
      connectors: job.scopeCap
        ? access.filter((key) => job.scopeCap?.connectors.includes(key))
        : access,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
    };
  }
}
