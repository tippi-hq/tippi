import { Approval, type DecideApproval, type PermissionScope } from '@tippi/protocol';
import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';
import { parseJson } from '../db/json.js';
import type { ApprovalRow } from '../db/schema.js';
import { type Tx, transaction } from '../db/transaction.js';
import type { EngineEvents } from '../events.js';
import { newId } from '../ids.js';
import { listAnswers, lockChat, recordAnswer } from '../permissions/chat-permissions.js';
import type { WaitCheck } from '../tasks/runner.js';
import type { TaskStore } from '../tasks/task-store.js';

/** A task waiting for an approval carries on once the user has decided either way. */
export function approvalDecided(approvals: Approvals): WaitCheck {
  return async (tx, task, reason) =>
    reason.kind === 'approval' &&
    (await approvals.get(task.tenantId, reason.approvalId, tx))?.status !== 'pending';
}

export class ApprovalError extends Error {
  constructor(
    message: string,
    readonly code: 'not-found' | 'conflict',
  ) {
    super(message);
    this.name = 'ApprovalError';
  }
}

const Action = Approval.shape.action;

function approvalFromRow(row: ApprovalRow): Approval {
  return {
    id: row.id,
    sessionId: row.session_id,
    taskId: row.task_id,
    agentId: row.agent_id,
    action: parseJson(Action, row.action, 'approvals.action'),
    status: Approval.shape.status.parse(row.status),
    createdAt: Number(row.created_at),
    decidedAt: row.decided_at === null ? null : Number(row.decided_at),
  };
}

/**
 * Actions waiting in a chat for the user's yes or no (SAFE-2). An answer holds for the rest of the
 * chat, for what the action covers. Deciding wakes the task.
 */
export class Approvals {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly events: EngineEvents,
    private readonly tasks: TaskStore,
  ) {}

  async add(
    tx: Tx,
    input: Omit<Approval, 'id' | 'status' | 'createdAt' | 'decidedAt'> & {
      tenantId: string;
      actionKey: string;
    },
  ): Promise<Approval> {
    const row: ApprovalRow = {
      id: newId(),
      tenant_id: input.tenantId,
      session_id: input.sessionId,
      task_id: input.taskId,
      agent_id: input.agentId,
      action_key: input.actionKey,
      action: JSON.stringify(input.action),
      status: 'pending',
      created_at: this.clock.now(),
      decided_at: null,
    };
    await tx.db.insertInto('approvals').values(row).execute();
    const approval = approvalFromRow(row);
    tx.afterCommit(() => this.#publish(input.tenantId, approval));
    return approval;
  }

  async get(tenantId: string, id: string, tx?: Tx): Promise<Approval | undefined> {
    const row = await (tx?.db ?? this.db.kysely)
      .selectFrom('approvals')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id)
      .executeTakeFirst();
    return row && approvalFromRow(row);
  }

  /**
   * The latest approval asked for this action in this task, if any. An expired one doesn't
   * count: nobody decided it, so after a restart or another model the action is asked again.
   */
  async forAction(
    tenantId: string,
    taskId: string,
    actionKey: string,
  ): Promise<Approval | undefined> {
    const row = await this.db.kysely
      .selectFrom('approvals')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('task_id', '=', taskId)
      .where('action_key', '=', actionKey)
      .where('status', '!=', 'expired')
      .orderBy('id', 'desc')
      .executeTakeFirst();
    return row && approvalFromRow(row);
  }

  async ofTask(tenantId: string, taskId: string): Promise<Approval[]> {
    return this.#list(tenantId, 'task_id', taskId);
  }

  async ofSession(tenantId: string, sessionId: string): Promise<Approval[]> {
    return this.#list(tenantId, 'session_id', sessionId);
  }

  async decide(tenantId: string, id: string, input: DecideApproval): Promise<Approval> {
    return transaction(this.db, async (tx) => {
      const approval = await this.get(tenantId, id, tx);
      if (!approval) throw new ApprovalError('Not found', 'not-found');
      if (approval.status !== 'pending') throw new ApprovalError('Already decided', 'conflict');
      const now = this.clock.now();
      const { sessionId } = approval;
      await lockChat(this.db, tx, tenantId, sessionId);
      const status = input.decision === 'approve' ? 'approved' : 'declined';
      await recordAnswer(tx, {
        tenantId,
        sessionId,
        // A one-off question's answer isn't kept: coversOf gives nothing for it.
        covers: coversOf(approval),
        answer: input.decision === 'approve' ? 'allow' : 'deny',
        now,
      });
      // Other questions in the chat that this answer covers are answered with it.
      const answers = new Map(
        (await listAnswers(tx.db, tenantId, sessionId)).map((each) => [each.key, each.answer]),
      );
      const settling = (await this.#list(tenantId, 'session_id', sessionId, tx)).flatMap(
        (each): { approval: Approval; status: 'approved' | 'declined' }[] => {
          if (each.id === approval.id) return [{ approval: each, status }];
          if (each.status !== 'pending' || each.action.once) return [];
          const covered = coversOf(each).map((scope) => answers.get(scope.key));
          const refused = each.action.refusedBy.some((key) => answers.get(key) === 'deny');
          if (refused || covered.includes('deny')) return [{ approval: each, status: 'declined' }];
          return covered.every((answer) => answer === 'allow')
            ? [{ approval: each, status: 'approved' }]
            : [];
        },
      );
      // One order for every decision, so two at once never wait on each other's locks.
      settling.sort(
        (a, b) =>
          a.approval.taskId.localeCompare(b.approval.taskId) ||
          a.approval.id.localeCompare(b.approval.id),
      );
      let decided: Approval | undefined;
      for (const each of settling) {
        const settled = await this.#settle(tx, tenantId, each.approval, each.status, now);
        if (each.approval.id === approval.id) decided = settled;
      }
      if (!decided) throw new ApprovalError('Already decided', 'conflict');
      return decided;
    });
  }

  /** Decides `approval` if it is still pending: undefined when it was settled meanwhile. */
  async #settle(
    tx: Tx,
    tenantId: string,
    approval: Approval,
    status: 'approved' | 'declined',
    now: number,
  ): Promise<Approval | undefined> {
    const { numUpdatedRows } = await tx.db
      .updateTable('approvals')
      .set({ status, decided_at: now })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', approval.id)
      .where('status', '=', 'pending')
      .executeTakeFirstOrThrow();
    if (numUpdatedRows === 0n) return undefined;
    // Locked, so a task parking on this approval either sees the decision or gets the wake.
    const task = await this.tasks.lock(tx, tenantId, approval.taskId);
    if (task) await this.tasks.wake(tx, task);
    const decided: Approval = { ...approval, status, decidedAt: now };
    tx.afterCommit(() => this.#publish(tenantId, decided));
    return decided;
  }

  /** The approved action was carried out. */
  async markDone(tx: Tx, tenantId: string, id: string): Promise<void> {
    await tx.db
      .updateTable('approvals')
      .set({ status: 'done' })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id)
      .execute();
    const approval = await this.get(tenantId, id, tx);
    if (approval) tx.afterCommit(() => this.#publish(tenantId, approval));
  }

  /**
   * Resolves once the user has decided, or rejects when `signal` aborts. Only CLI agents hold a
   * call open like this; they run on the user's Mac, where one engine process holds both ends.
   */
  decision(tenantId: string, id: string, signal: AbortSignal): Promise<Approval> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const settle = (finish: () => void) => {
        if (settled) return;
        settled = true;
        unsubscribe();
        signal.removeEventListener('abort', onAbort);
        finish();
      };
      const onAbort = () => settle(() => reject(signal.reason));
      // Events only hint that something changed; the row is the truth.
      const check = () =>
        this.get(tenantId, id).then(
          (approval) => {
            if (!approval) settle(() => reject(new ApprovalError('Not found', 'not-found')));
            else if (approval.status !== 'pending') settle(() => resolve(approval));
          },
          (error: unknown) => settle(() => reject(error)),
        );
      const unsubscribe = this.events.subscribe(({ tenantId: tenant, event }) => {
        if (tenant === tenantId && event.type === 'approval' && event.approval.id === id) {
          void check();
        }
      });
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
      else void check();
    });
  }

  /**
   * The agent stopped waiting: what is still pending, in its whole task or one call, can no longer
   * be done.
   */
  async expirePending(tenantId: string, where: { taskId: string } | { id: string }): Promise<void> {
    await transaction(this.db, async (tx) => {
      const pending = await tx.db
        .selectFrom('approvals')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where(
          'taskId' in where ? 'task_id' : 'id',
          '=',
          'taskId' in where ? where.taskId : where.id,
        )
        .where('status', '=', 'pending')
        .execute();
      if (pending.length === 0) return;
      await tx.db
        .updateTable('approvals')
        .set({ status: 'expired' })
        .where(
          'id',
          'in',
          pending.map((row) => row.id),
        )
        .execute();
      for (const row of pending) {
        const expired: Approval = { ...approvalFromRow(row), status: 'expired' };
        tx.afterCommit(() => this.#publish(tenantId, expired));
      }
    });
  }

  async #list(tenantId: string, column: 'task_id' | 'session_id', value: string, tx?: Tx) {
    const rows = await (tx?.db ?? this.db.kysely)
      .selectFrom('approvals')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where(column, '=', value)
      .orderBy('created_at')
      .execute();
    return rows.map(approvalFromRow);
  }

  #publish(tenantId: string, approval: Approval): void {
    this.events.emit({ tenantId, event: { type: 'approval', approval } });
  }
}

/**
 * What an answer to `approval` covers: nothing for a one-off question, and its tool for one asked
 * before chat-wide answers.
 */
function coversOf(approval: Approval): PermissionScope[] {
  const { covers, tool, label, once } = approval.action;
  if (once) return [];
  return covers.length > 0 ? covers : [{ key: tool, label }];
}
