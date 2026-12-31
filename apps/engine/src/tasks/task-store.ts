import {
  Budget,
  EMPTY_USAGE,
  FINAL_TASK_STATES,
  Scope,
  Stage,
  type Task,
  TaskInput,
  TaskState,
  Trigger,
  Usage,
  WaitReason,
} from '@tippi/protocol';
import { z } from 'zod';
import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';
import { parseJson } from '../db/json.js';
import type { TaskRow } from '../db/schema.js';
import type { Tx } from '../db/transaction.js';
import { newId } from '../ids.js';
import type { Queue } from '../queue/queue.js';
import { narrowScope } from './limits.js';
import type { Bounces } from './stage-machine.js';

export interface NewTask {
  tenantId: string;
  kind: string;
  input?: TaskInput;
  goal: string;
  doneWhen: string;
  trigger: Trigger;
  owner: string;
  scope: Scope;
  budget: Budget;
  agentId?: string | null;
  projectId?: string | null;
  sessionId?: string | null;
  expiresAt?: number | null;
  /** Creates a child (same agent) or, with `delegated`, a task for another agent. */
  parent?: Task;
  delegated?: boolean;
}

const BouncesSchema = z.partialRecord(Stage, z.number().int().nonnegative());

export function taskFromRow(row: TaskRow): Task & { tenantId: string; bounces: Bounces } {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    kind: row.kind,
    input: parseJson(TaskInput, row.input, 'tasks.input'),
    agentId: row.agent_id,
    projectId: row.project_id,
    sessionId: row.session_id,
    parentId: row.parent_id,
    rootId: row.root_id,
    goal: row.goal,
    doneWhen: row.done_when,
    trigger: parseJson(Trigger, row.trigger, 'tasks.trigger'),
    owner: row.owner,
    scope: parseJson(Scope, row.scope, 'tasks.scope'),
    budget: parseJson(Budget, row.budget, 'tasks.budget'),
    usage: parseJson(Usage, row.usage, 'tasks.usage'),
    expiresAt: row.expires_at === null ? null : Number(row.expires_at),
    state: TaskState.parse(row.state),
    stage: Stage.parse(row.stage),
    waitingFor:
      row.waiting_for === null ? null : parseJson(WaitReason, row.waiting_for, 'tasks.waiting_for'),
    bounces: parseJson(BouncesSchema, row.bounces, 'tasks.bounces'),
    result: row.result === null ? null : parseJson(z.unknown(), row.result, 'tasks.result'),
    pausedAt: row.paused_at === null ? null : Number(row.paused_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export type StoredTask = ReturnType<typeof taskFromRow>;

/** Public shape: internal bookkeeping (tenant, bounce counts) stays inside the engine. */
export function toTaskDto({ tenantId: _tenant, bounces: _bounces, ...task }: StoredTask): Task {
  return task;
}

export type TaskChange = Partial<
  Pick<StoredTask, 'state' | 'stage' | 'waitingFor' | 'bounces' | 'usage' | 'result' | 'pausedAt'>
>;

/** Task persistence. Every change that needs follow-up work enqueues it in the same transaction. */
export class TaskStore {
  constructor(
    private readonly db: Db,
    private readonly queue: Queue,
    private readonly clock: Clock,
  ) {}

  async create(tx: Tx, task: NewTask): Promise<StoredTask> {
    const id = newId();
    const now = this.clock.now();
    const parent = task.parent;
    const row: TaskRow = {
      id,
      tenant_id: task.tenantId,
      agent_id: task.agentId ?? parent?.agentId ?? null,
      project_id: task.projectId ?? parent?.projectId ?? null,
      session_id: task.sessionId ?? parent?.sessionId ?? null,
      parent_id: parent?.id ?? null,
      root_id: parent?.rootId ?? id,
      kind: task.kind,
      input: JSON.stringify(task.input ?? {}),
      goal: task.goal,
      done_when: task.doneWhen,
      trigger: JSON.stringify(task.trigger),
      owner: parent?.owner ?? task.owner,
      scope: JSON.stringify(parent ? narrowScope(parent.scope, task.scope) : task.scope),
      budget: JSON.stringify(task.budget),
      usage: JSON.stringify(EMPTY_USAGE),
      expires_at: task.expiresAt ?? null,
      state: 'created',
      stage: 'frame',
      waiting_for: null,
      bounces: '{}',
      result: null,
      paused_at: null,
      created_at: now,
      updated_at: now,
    };
    await tx.db.insertInto('tasks').values(row).execute();
    await this.enqueueRun(tx, taskFromRow(row), now);
    return taskFromRow(row);
  }

  async get(tenantId: string, id: string, tx?: Tx): Promise<StoredTask | undefined> {
    const kysely = tx ? tx.db : this.db.kysely;
    const row = await kysely
      .selectFrom('tasks')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id)
      .executeTakeFirst();
    return row && taskFromRow(row);
  }

  /** Read a task and hold its row until the transaction ends, so signals and steps serialise. */
  async lock(tx: Tx, tenantId: string, id: string): Promise<StoredTask | undefined> {
    let query = tx.db
      .selectFrom('tasks')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id);
    if (this.db.kind === 'postgres') query = query.forUpdate();
    const row = await query.executeTakeFirst();
    return row && taskFromRow(row);
  }

  async update(tx: Tx, task: StoredTask, change: TaskChange): Promise<StoredTask> {
    const now = this.clock.now();
    const next = { ...task, ...change, updatedAt: now };
    await tx.db
      .updateTable('tasks')
      .set({
        state: next.state,
        stage: next.stage,
        waiting_for: next.waitingFor === null ? null : JSON.stringify(next.waitingFor),
        bounces: JSON.stringify(next.bounces),
        usage: JSON.stringify(next.usage),
        result: next.result === null ? null : JSON.stringify(next.result),
        paused_at: next.pausedAt,
        updated_at: now,
      })
      .where('tenant_id', '=', task.tenantId)
      .where('id', '=', task.id)
      .execute();
    return next;
  }

  /** Schedule the task's next run. All of a task's run jobs share one key: one runs at a time. */
  async enqueueRun(tx: Tx, task: Pick<Task, 'id' | 'agentId'> & { tenantId: string }, at: number) {
    await this.queue.enqueue(
      tx,
      {
        tenantId: task.tenantId,
        agentId: task.agentId,
        taskId: task.id,
        lane: 'llm',
        kind: at > this.clock.now() ? 'wake' : 'step',
        runAt: at,
        dedupeKey: `task:${task.id}`,
      },
      { advance: true },
    );
  }

  /**
   * Wake a waiting task now. Call with the task locked, after recording the signal (an approval
   * decision, a child's result), so the runner either sees the signal or gets this wake.
   */
  async wake(tx: Tx, task: StoredTask): Promise<void> {
    if (task.state !== 'waiting' || task.pausedAt !== null) return;
    await this.enqueueRun(tx, task, this.clock.now());
  }

  async children(tenantId: string, parentId: string, tx?: Tx): Promise<StoredTask[]> {
    const kysely = tx ? tx.db : this.db.kysely;
    const rows = await kysely
      .selectFrom('tasks')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('parent_id', '=', parentId)
      .orderBy('created_at')
      .execute();
    return rows.map(taskFromRow);
  }

  /** Whether a chat has a task that hasn't ended, or `id` is such a task itself. */
  async isWorking(tenantId: string, id: string): Promise<boolean> {
    const open = await this.db.kysely
      .selectFrom('tasks')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('state', 'not in', FINAL_TASK_STATES)
      .where((eb) => eb.or([eb('session_id', '=', id), eb('id', '=', id)]))
      .limit(1)
      .executeTakeFirst();
    return open !== undefined;
  }
}

export function isFinal(task: Pick<Task, 'state'>): boolean {
  return FINAL_TASK_STATES.includes(task.state);
}
