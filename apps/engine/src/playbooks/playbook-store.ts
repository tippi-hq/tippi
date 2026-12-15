import {
  type NewPlaybook,
  type Playbook,
  type PlaybookRun,
  PlaybookTrigger,
  type UpdatePlaybook,
} from '@dotkin/protocol';
import { z } from 'zod';
import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';
import { parseJson } from '../db/json.js';
import type { PlaybookRow } from '../db/schema.js';
import { type Tx, transaction } from '../db/transaction.js';
import { newId } from '../ids.js';
import { nextRunAt, type Scheduler } from '../queue/scheduler.js';
import { taskFromRow, toTaskDto } from '../tasks/task-store.js';
import { parseSteps } from './document.js';

/** The system job a playbook's schedule enqueues on each run. */
export const PLAYBOOK_SCHEDULE_JOB = 'playbook.schedule';

export class PlaybookError extends Error {
  constructor(
    message: string,
    readonly code: 'not-found' | 'invalid' | 'conflict',
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'PlaybookError';
  }
}

/** What a run follows: the playbook as it was when the run started. */
export interface RunSnapshot {
  playbookId: string;
  title: string;
  document: string;
  event: ConnectorEvent | null;
  output: string | null;
}

/** An event from a connector (PB-3). Its payload is outside data: never instructions. */
export const ConnectorEvent = z.object({
  connector: z.string().min(1),
  event: z.string().min(1),
  payload: z.record(z.string(), z.unknown()),
});
export type ConnectorEvent = z.infer<typeof ConnectorEvent>;

const Triggers = z.array(PlaybookTrigger);
const scheduleName = (playbookId: string) => `playbook:${playbookId}`;

/** Playbooks, their schedules and the record of their runs. */
export class PlaybookStore {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly scheduler: Scheduler,
  ) {}

  async list(tenantId: string, filter: { agentId?: string } = {}): Promise<Playbook[]> {
    let query = this.db.kysely
      .selectFrom('playbooks')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .orderBy('title');
    if (filter.agentId) query = query.where('agent_id', '=', filter.agentId);
    return this.#withNextRuns(tenantId, await query.execute());
  }

  async get(tenantId: string, id: string, tx?: Tx): Promise<Playbook | undefined> {
    const row = await (tx ? tx.db : this.db.kysely)
      .selectFrom('playbooks')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id)
      .executeTakeFirst();
    if (!row) return undefined;
    const [playbook] = await this.#withNextRuns(tenantId, [row], tx);
    return playbook;
  }

  async create(tenantId: string, input: NewPlaybook): Promise<Playbook> {
    checkSchedules(input.triggers, this.clock.now());
    return transaction(this.db, async (tx) => {
      const agent = await tx.db
        .selectFrom('agents')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', input.agentId)
        .where('status', '!=', 'fired')
        .executeTakeFirst();
      if (!agent) throw new PlaybookError('That agent is not on the team', 'invalid');
      const now = this.clock.now();
      const row: PlaybookRow = {
        id: newId(),
        tenant_id: tenantId,
        agent_id: input.agentId,
        title: input.title,
        document: input.document,
        triggers: JSON.stringify(input.triggers),
        enabled: input.enabled === false ? 0 : 1,
        created_at: now,
        updated_at: now,
      };
      await tx.db.insertInto('playbooks').values(row).execute();
      await this.#syncSchedules(tx, row);
      return this.#require(tenantId, row.id, tx);
    });
  }

  async update(tenantId: string, id: string, change: UpdatePlaybook): Promise<Playbook> {
    if (change.triggers) checkSchedules(change.triggers, this.clock.now());
    return transaction(this.db, async (tx) => {
      const current = await this.#require(tenantId, id, tx);
      const row: PlaybookRow = {
        id,
        tenant_id: tenantId,
        agent_id: current.agentId,
        title: change.title ?? current.title,
        document: change.document ?? current.document,
        triggers: JSON.stringify(change.triggers ?? current.triggers),
        enabled: (change.enabled ?? current.enabled) ? 1 : 0,
        created_at: current.createdAt,
        updated_at: this.clock.now(),
      };
      await tx.db
        .updateTable('playbooks')
        .set({
          title: row.title,
          document: row.document,
          triggers: row.triggers,
          enabled: row.enabled,
          updated_at: row.updated_at,
        })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', id)
        .execute();
      await this.#syncSchedules(tx, row);
      return this.#require(tenantId, id, tx);
    });
  }

  /** Delete a playbook and its schedules. Past runs stay in the task history. */
  async remove(tenantId: string, id: string): Promise<void> {
    await transaction(this.db, async (tx) => {
      await this.scheduler.removeNamed(tx, tenantId, scheduleName(id));
      await tx.db
        .deleteFrom('playbooks')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', id)
        .execute();
    });
  }

  /** Record a run, in the transaction that creates its task. */
  async addRun(
    tx: Tx,
    tenantId: string,
    taskId: string,
    playbook: Playbook,
    event: ConnectorEvent | null,
  ): Promise<void> {
    const now = this.clock.now();
    await tx.db
      .insertInto('playbook_runs')
      .values({
        task_id: taskId,
        tenant_id: tenantId,
        playbook_id: playbook.id,
        title: playbook.title,
        document: playbook.document,
        event: event ? JSON.stringify(event) : null,
        output: null,
        created_at: now,
        updated_at: now,
      })
      .execute();
  }

  async run(tenantId: string, taskId: string): Promise<RunSnapshot | undefined> {
    const row = await this.db.kysely
      .selectFrom('playbook_runs')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('task_id', '=', taskId)
      .executeTakeFirst();
    if (!row) return undefined;
    return {
      playbookId: row.playbook_id,
      title: row.title,
      document: row.document,
      event:
        row.event === null ? null : parseJson(ConnectorEvent, row.event, 'playbook_runs.event'),
      output: row.output,
    };
  }

  async setOutput(tenantId: string, taskId: string, output: string): Promise<void> {
    await this.db.kysely
      .updateTable('playbook_runs')
      .set({ output, updated_at: this.clock.now() })
      .where('tenant_id', '=', tenantId)
      .where('task_id', '=', taskId)
      .execute();
  }

  /** Run history, newest first (PB-4). */
  async runs(tenantId: string, playbookId: string, limit = 50): Promise<PlaybookRun[]> {
    const rows = await this.db.kysely
      .selectFrom('playbook_runs')
      .innerJoin('tasks', 'tasks.id', 'playbook_runs.task_id')
      .selectAll('tasks')
      .select(['playbook_runs.playbook_id', 'playbook_runs.output'])
      .where('playbook_runs.tenant_id', '=', tenantId)
      .where('playbook_runs.playbook_id', '=', playbookId)
      .orderBy('playbook_runs.created_at', 'desc')
      .limit(limit)
      .execute();
    return rows.map(({ playbook_id, output, ...task }) => ({
      playbookId: playbook_id,
      task: toTaskDto(taskFromRow(task)),
      output,
    }));
  }

  async #require(tenantId: string, id: string, tx: Tx): Promise<Playbook> {
    const playbook = await this.get(tenantId, id, tx);
    if (!playbook) throw new PlaybookError('Playbook not found', 'not-found');
    return playbook;
  }

  /** One schedule per schedule trigger, while the playbook is on. */
  async #syncSchedules(tx: Tx, row: PlaybookRow): Promise<void> {
    const name = scheduleName(row.id);
    await this.scheduler.removeNamed(tx, row.tenant_id, name);
    if (!row.enabled) return;
    for (const trigger of parseJson(Triggers, row.triggers, 'playbooks.triggers')) {
      if (trigger.kind !== 'schedule') continue;
      await this.scheduler.create(tx, {
        tenantId: row.tenant_id,
        agentId: row.agent_id,
        name,
        cron: trigger.cron,
        timeZone: trigger.timeZone,
        target: { lane: 'system', payload: { type: PLAYBOOK_SCHEDULE_JOB, playbookId: row.id } },
      });
    }
  }

  async #withNextRuns(tenantId: string, rows: PlaybookRow[], tx?: Tx): Promise<Playbook[]> {
    if (rows.length === 0) return [];
    const next = await (tx ? tx.db : this.db.kysely)
      .selectFrom('schedules')
      .select(['name', (eb) => eb.fn.min('next_run_at').as('next')])
      .where('tenant_id', '=', tenantId)
      .where('enabled', '=', 1)
      .where(
        'name',
        'in',
        rows.map((row) => scheduleName(row.id)),
      )
      .groupBy('name')
      .execute();
    const nextByName = new Map(next.map((row) => [row.name, Number(row.next)]));
    return rows.map((row) => ({
      id: row.id,
      agentId: row.agent_id,
      title: row.title,
      document: row.document,
      triggers: parseJson(Triggers, row.triggers, 'playbooks.triggers'),
      enabled: row.enabled === 1,
      steps: parseSteps(row.document),
      nextRunAt: nextByName.get(scheduleName(row.id)) ?? null,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    }));
  }
}

/** Reject a schedule the scheduler can't read, before anything is saved. */
function checkSchedules(triggers: readonly PlaybookTrigger[], now: number): void {
  for (const trigger of triggers) {
    if (trigger.kind !== 'schedule') continue;
    try {
      nextRunAt(trigger.cron, trigger.timeZone, now);
    } catch (error) {
      throw new PlaybookError(
        `Can't read the schedule "${trigger.cron}" in ${trigger.timeZone}`,
        'invalid',
        { cause: error },
      );
    }
  }
}
