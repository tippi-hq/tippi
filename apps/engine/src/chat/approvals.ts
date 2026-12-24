import { AlwaysIn, Approval, type DecideApproval, type PermissionScope } from '@tippi/protocol';
import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';
import { parseJson } from '../db/json.js';
import type { ApprovalRow } from '../db/schema.js';
import { type Tx, transaction } from '../db/transaction.js';
import type { EngineEvents } from '../events.js';
import { newId } from '../ids.js';
import {
  type ChatPermission,
  listAnswers,
  lockChat,
  recordAnswer,
} from '../permissions/chat-permissions.js';
import { listProjectAllows, recordProjectAllow } from '../permissions/project-permissions.js';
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
    readonly code: 'not-found' | 'conflict' | 'invalid',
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
    alwaysIn: row.always_in === null ? null : AlwaysIn.parse(row.always_in),
    createdAt: Number(row.created_at),
    decidedAt: row.decided_at === null ? null : Number(row.decided_at),
  };
}

/**
 * Actions waiting in a chat for the user's yes or no (SAFE-2). An answer holds for what the action
 * covers: a Deny for the rest of the chat, an Always there or in every chat of the project.
 * Deciding wakes the task.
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
    input: Omit<Approval, 'id' | 'status' | 'alwaysIn' | 'createdAt' | 'decidedAt'> & {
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
      always_in: null,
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
      const projectOnly = approval.action.always === 'project';
      if (input.once && !projectOnly && !approval.action.once) {
        throw new ApprovalError('This answer holds for the rest of the chat', 'conflict');
      }
      // Allow once, and a one-off question, answer this call only.
      const oneOff = input.once === true || approval.action.once;
      if (input.alwaysIn && (oneOff || status === 'declined')) {
        throw new ApprovalError('Only an Always holds in a chat or a project', 'conflict');
      }
      if (input.alwaysIn === 'chat' && projectOnly) {
        throw new ApprovalError('This Always holds in the whole project', 'conflict');
      }
      const alwaysIn: AlwaysIn | null =
        oneOff || status === 'declined'
          ? null
          : projectOnly
            ? 'project'
            : (input.alwaysIn ?? 'chat');
      const projectId = await this.#projectOf(tx, tenantId, sessionId);
      // A project-only card's Deny answers the call; every other Deny holds for the chat.
      if (!oneOff && !projectOnly && alwaysIn !== 'project') {
        await recordAnswer(tx, {
          tenantId,
          sessionId,
          covers: coversOf(approval),
          answer: status === 'approved' ? 'allow' : 'deny',
          now,
        });
      }
      if (alwaysIn === 'project') {
        if (!projectId) throw new ApprovalError('Not found', 'not-found');
        await recordProjectAllow(tx, { tenantId, projectId, covers: coversOf(approval), now });
      }
      // Other questions in the chat that this answer covers are answered with it.
      const projectAllows = projectId ? await listProjectAllows(tx.db, tenantId, projectId) : [];
      const chatAnswers = await listAnswers(tx.db, tenantId, sessionId);
      const settling = (await this.#list(tenantId, 'session_id', sessionId, tx)).flatMap(
        (each): Settling[] => {
          if (each.id === approval.id) return [{ approval: each, status, alwaysIn }];
          if (each.status !== 'pending' || each.action.once) return [];
          const settles = settledBy(each, projectAllows, chatAnswers);
          return settles ? [settles] : [];
        },
      );
      // Waiting in the project's other chats, what it now allows goes ahead too.
      if (alwaysIn === 'project' && projectId) {
        settling.push(
          ...(await this.#allowedElsewhere(tx, tenantId, approval, projectId, projectAllows)),
        );
      }
      // One order for every decision, so two at once never wait on each other's locks.
      settling.sort(
        (a, b) =>
          a.approval.taskId.localeCompare(b.approval.taskId) ||
          a.approval.id.localeCompare(b.approval.id),
      );
      let decided: Approval | undefined;
      for (const each of settling) {
        const settled = await this.#settle(tx, tenantId, each, now);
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
    { approval, status, alwaysIn }: Settling,
    now: number,
  ): Promise<Approval | undefined> {
    const { numUpdatedRows } = await tx.db
      .updateTable('approvals')
      .set({ status, always_in: alwaysIn, decided_at: now })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', approval.id)
      .where('status', '=', 'pending')
      .executeTakeFirstOrThrow();
    if (numUpdatedRows === 0n) return undefined;
    // Locked, so a task parking on this approval either sees the decision or gets the wake.
    const task = await this.tasks.lock(tx, tenantId, approval.taskId);
    if (task) await this.tasks.wake(tx, task);
    const decided: Approval = { ...approval, status, alwaysIn, decidedAt: now };
    tx.afterCommit(() => this.#publish(tenantId, decided));
    return decided;
  }

  /**
   * Questions waiting in the project's other chats that its allows now cover, unless that chat
   * refused what they cover.
   */
  async #allowedElsewhere(
    tx: Tx,
    tenantId: string,
    decided: Approval,
    projectId: string,
    projectAllows: ChatPermission[],
  ): Promise<Settling[]> {
    const rows = await tx.db
      .selectFrom('approvals')
      .innerJoin('sessions', 'sessions.id', 'approvals.session_id')
      .selectAll('approvals')
      .where('approvals.tenant_id', '=', tenantId)
      .where('sessions.tenant_id', '=', tenantId)
      .where('sessions.project_id', '=', projectId)
      .where('approvals.session_id', '!=', decided.sessionId)
      .where('approvals.status', '=', 'pending')
      .execute();
    const allowed: Settling[] = [];
    for (const each of rows.map(approvalFromRow)) {
      if (each.action.once) continue;
      const chatAnswers = await listAnswers(tx.db, tenantId, each.sessionId);
      const settles = settledBy(each, projectAllows, chatAnswers);
      // A Deny there is that chat's to act on, when it is next answered or asked.
      if (settles?.status === 'approved') allowed.push(settles);
    }
    return allowed;
  }

  async #projectOf(tx: Tx, tenantId: string, sessionId: string): Promise<string | undefined> {
    const row = await tx.db
      .selectFrom('sessions')
      .select('project_id')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', sessionId)
      .executeTakeFirst();
    return row?.project_id;
  }

  /**
   * Pending questions that something other than the user can end: handovers, whose tabs close with
   * the engine, and installs, once the program is there another way.
   */
  async pendingOf(tenantId: string, kind: 'handover' | 'install'): Promise<Approval[]> {
    const rows = await this.db.kysely
      .selectFrom('approvals')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('status', '=', 'pending')
      .execute();
    return rows.map(approvalFromRow).filter((approval) => approval.action[kind]);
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
/** A question decided, and where its Always holds: null for a Deny or a one-time answer. */
interface Settling {
  approval: Approval;
  status: 'approved' | 'declined';
  alwaysIn: AlwaysIn | null;
}

/**
 * How the answers standing now settle a waiting question, if they do. The chat's own answers beat
 * its project's allows. Approved, it holds in the project only when the project alone allows it.
 */
function settledBy(
  approval: Approval,
  projectAllows: readonly ChatPermission[],
  chatAnswers: readonly ChatPermission[],
): Settling | undefined {
  const inChat = new Map(chatAnswers.map((each) => [each.key, each.answer]));
  const inProject = new Set(projectAllows.map((each) => each.key));
  const answerTo = (key: string) => inChat.get(key) ?? (inProject.has(key) ? 'allow' : undefined);
  const covers = coversOf(approval);
  const answers = covers.map((scope) => answerTo(scope.key));
  const refused = approval.action.refusedBy.some((key) => answerTo(key) === 'deny');
  if (refused || answers.includes('deny')) return { approval, status: 'declined', alwaysIn: null };
  if (!answers.every((answer) => answer === 'allow')) return undefined;
  const projectOnly = covers.every((scope) => !inChat.has(scope.key));
  return { approval, status: 'approved', alwaysIn: projectOnly ? 'project' : 'chat' };
}

function coversOf(approval: Approval): PermissionScope[] {
  const { covers, tool, label, once } = approval.action;
  if (once) return [];
  return covers.length > 0 ? covers : [{ key: tool, label }];
}
