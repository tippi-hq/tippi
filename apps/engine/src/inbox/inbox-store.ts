import {
  type DecideInboxItem,
  Evidence,
  type InboxItem,
  InboxKind,
  InboxStatus,
  ProposedAction,
} from '@dotkin/protocol';
import { z } from 'zod';
import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';
import { parseJson } from '../db/json.js';
import type { InboxItemRow } from '../db/schema.js';
import { type Tx, transaction } from '../db/transaction.js';
import type { EngineEvents } from '../events.js';
import { newId } from '../ids.js';
import type { TaskStore } from '../tasks/task-store.js';

export interface NewInboxItem {
  tenantId: string;
  agentId: string | null;
  taskId: string | null;
  kind: InboxItem['kind'];
  title: string;
  body?: string;
  why: string;
  evidence?: InboxItem['evidence'];
  action?: InboxItem['action'];
  actionKey?: string;
  ref?: string;
  status?: InboxItem['status'];
  urgent?: boolean;
}

export class InboxError extends Error {
  constructor(
    message: string,
    readonly code: 'not-found' | 'conflict',
  ) {
    super(message);
    this.name = 'InboxError';
  }
}

function itemFromRow(row: InboxItemRow): InboxItem {
  return {
    id: row.id,
    agentId: row.agent_id,
    taskId: row.task_id,
    kind: InboxKind.parse(row.kind),
    title: row.title,
    body: row.body,
    why: row.why,
    evidence: parseJson(z.array(Evidence), row.evidence, 'inbox_items.evidence'),
    action:
      row.action === null ? null : parseJson(ProposedAction, row.action, 'inbox_items.action'),
    ref: row.ref,
    status: InboxStatus.parse(row.status),
    urgent: row.urgent === 1,
    note: row.note,
    createdAt: Number(row.created_at),
    decidedAt: row.decided_at === null ? null : Number(row.decided_at),
  };
}

/** Kinds the user approves or rejects; the rest are read and dismissed. */
const DECIDABLE: readonly InboxItem['kind'][] = ['approval', 'goal', 'conflict'];

/** What else changes, in the same transaction, when an item of a kind is decided. */
export type InboxReactions = Partial<
  Record<InboxItem['kind'], (tx: Tx, tenantId: string, item: InboxItem) => Promise<void>>
>;

/** The user's inbox (SAFE-1). Deciding an approval wakes the task waiting on it. */
export class InboxStore {
  readonly reactions: InboxReactions = {};
  /** Told about each new item once it is committed, e.g. to decide whether to interrupt. */
  onAdded: ((tenantId: string, item: InboxItem) => void) | undefined;

  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly events: EngineEvents,
    private readonly tasks: TaskStore,
  ) {}

  async add(tx: Tx, item: NewInboxItem): Promise<InboxItem> {
    const row: InboxItemRow = {
      id: newId(),
      tenant_id: item.tenantId,
      agent_id: item.agentId,
      task_id: item.taskId,
      kind: item.kind,
      title: item.title,
      body: item.body ?? '',
      why: item.why,
      evidence: JSON.stringify(item.evidence ?? []),
      action: item.action ? JSON.stringify(item.action) : null,
      action_key: item.actionKey ?? null,
      ref: item.ref ?? null,
      status: item.status ?? 'pending',
      urgent: item.urgent ? 1 : 0,
      note: null,
      created_at: this.clock.now(),
      decided_at: null,
    };
    await tx.db.insertInto('inbox_items').values(row).execute();
    const added = itemFromRow(row);
    tx.afterCommit(() => {
      this.#publish(item.tenantId, added);
      this.onAdded?.(item.tenantId, added);
    });
    return added;
  }

  async list(
    tenantId: string,
    filter: {
      status?: InboxItem['status'];
      agentId?: string;
      taskId?: string;
      limit?: number;
    } = {},
  ): Promise<InboxItem[]> {
    let query = this.db.kysely
      .selectFrom('inbox_items')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .orderBy('created_at', 'desc')
      .limit(filter.limit ?? 200);
    if (filter.status) query = query.where('status', '=', filter.status);
    if (filter.agentId) query = query.where('agent_id', '=', filter.agentId);
    if (filter.taskId) query = query.where('task_id', '=', filter.taskId);
    return (await query.execute()).map(itemFromRow);
  }

  async get(tenantId: string, id: string, tx?: Tx): Promise<InboxItem | undefined> {
    const row = await (tx ? tx.db : this.db.kysely)
      .selectFrom('inbox_items')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id)
      .executeTakeFirst();
    return row && itemFromRow(row);
  }

  /** The approval for one action of one task, if it was already asked for. */
  async forAction(
    tenantId: string,
    taskId: string,
    actionKey: string,
  ): Promise<InboxItem | undefined> {
    const row = await this.db.kysely
      .selectFrom('inbox_items')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('task_id', '=', taskId)
      .where('action_key', '=', actionKey)
      .executeTakeFirst();
    return row && itemFromRow(row);
  }

  async decide(tenantId: string, id: string, decision: DecideInboxItem): Promise<InboxItem> {
    return transaction(this.db, async (tx) => {
      const item = await this.get(tenantId, id, tx);
      if (!item) throw new InboxError('Not found', 'not-found');
      if (item.status !== 'pending') throw new InboxError('Already decided', 'conflict');
      if (decision.decision !== 'dismiss' && !DECIDABLE.includes(item.kind)) {
        throw new InboxError(
          'Only approvals, goals and conflicts can be approved or rejected',
          'conflict',
        );
      }
      const status: InboxItem['status'] =
        decision.decision === 'approve'
          ? 'approved'
          : decision.decision === 'reject'
            ? 'rejected'
            : 'dismissed';
      const action =
        item.action && decision.input ? { ...item.action, input: decision.input } : item.action;
      const now = this.clock.now();
      await tx.db
        .updateTable('inbox_items')
        .set({
          status,
          note: decision.note ?? null,
          action: action ? JSON.stringify(action) : null,
          decided_at: now,
        })
        .where('id', '=', id)
        .execute();
      const decided = { ...item, status, action, note: decision.note ?? null, decidedAt: now };
      await this.reactions[item.kind]?.(tx, tenantId, decided);
      if (item.taskId) {
        // Locked, so a task parking on this approval either sees the decision or gets the wake.
        const task = await this.tasks.lock(tx, tenantId, item.taskId);
        if (task) await this.tasks.wake(tx, task);
      }
      tx.afterCommit(() => this.#publish(tenantId, decided));
      return decided;
    });
  }

  /** Items of one agent about one thing (`ref`), newest first. */
  async byRef(tenantId: string, agentId: string, ref: string, tx?: Tx): Promise<InboxItem[]> {
    const rows = await (tx ? tx.db : this.db.kysely)
      .selectFrom('inbox_items')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('agent_id', '=', agentId)
      .where('ref', '=', ref)
      .orderBy('created_at', 'desc')
      .execute();
    return rows.map(itemFromRow);
  }

  /** Items created since `since`, oldest first, for digests. */
  async since(tenantId: string, since: number): Promise<InboxItem[]> {
    const rows = await this.db.kysely
      .selectFrom('inbox_items')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('created_at', '>', since)
      .orderBy('created_at')
      .execute();
    return rows.map(itemFromRow);
  }

  /** Refresh a finding's evidence after a re-check, or close it (PRO-7). */
  async update(
    tx: Tx,
    tenantId: string,
    id: string,
    change: { evidence?: InboxItem['evidence']; status?: InboxItem['status']; note?: string },
  ): Promise<void> {
    await tx.db
      .updateTable('inbox_items')
      .set({
        evidence: change.evidence && JSON.stringify(change.evidence),
        status: change.status,
        note: change.note,
        decided_at: change.status ? this.clock.now() : undefined,
      })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id)
      .execute();
    const updated = await this.get(tenantId, id, tx);
    if (updated) tx.afterCommit(() => this.#publish(tenantId, updated));
  }

  /** Mark an approved action as carried out. */
  async markDone(tx: Tx, tenantId: string, id: string): Promise<void> {
    await tx.db
      .updateTable('inbox_items')
      .set({ status: 'done' })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id)
      .execute();
  }

  #publish(tenantId: string, item: InboxItem): void {
    this.events.emit({ tenantId, event: { type: 'inbox', item } });
  }
}
