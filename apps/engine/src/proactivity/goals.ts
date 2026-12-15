import { type Goal, GoalStatus, type InboxItem, type UpdateGoal } from '@dotkin/protocol';
import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';
import type { GoalRow } from '../db/schema.js';
import { type Tx, transaction } from '../db/transaction.js';
import { newId } from '../ids.js';
import type { InboxStore } from '../inbox/inbox-store.js';

function goalFromRow(row: GoalRow): Goal {
  return {
    id: row.id,
    agentId: row.agent_id,
    text: row.text,
    status: GoalStatus.parse(row.status),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export class GoalNotFoundError extends Error {
  constructor() {
    super('Goal not found');
    this.name = 'GoalNotFoundError';
  }
}

/**
 * Standing goals (PRO-1). Agents propose them (from their role on hire, or as they learn the
 * job); each proposal goes to the inbox, and only goals the user confirms steer the agent.
 */
/** Goal proposals an agent may have waiting for the user at once. */
const MAX_WAITING = 3;

export class GoalStore {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly inbox: InboxStore,
  ) {
    inbox.reactions.goal = (tx, tenantId, item) => this.#decided(tx, tenantId, item);
  }

  async list(tenantId: string, agentId: string, tx?: Tx): Promise<Goal[]> {
    const rows = await (tx ? tx.db : this.db.kysely)
      .selectFrom('goals')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('agent_id', '=', agentId)
      .where('status', '!=', 'retired')
      .orderBy('created_at')
      .execute();
    return rows.map(goalFromRow);
  }

  /** Ask the user to confirm a goal. A goal the agent already has is not proposed again. */
  /**
   * Propose a goal for the user to confirm. Refused if the agent already has it, or already has
   * MAX_WAITING proposals the user hasn't decided on, so proposals can't pile up in the inbox.
   */
  async propose(
    tx: Tx,
    goal: { tenantId: string; agentId: string; text: string; why: string },
  ): Promise<Goal | 'duplicate' | 'too-many-waiting'> {
    const existing = await this.list(goal.tenantId, goal.agentId, tx);
    const normalized = goal.text.trim().toLowerCase();
    if (existing.some((each) => each.text.trim().toLowerCase() === normalized)) return 'duplicate';
    if (existing.filter((each) => each.status === 'proposed').length >= MAX_WAITING) {
      return 'too-many-waiting';
    }
    const row = this.#row(goal.tenantId, goal.agentId, goal.text.trim(), 'proposed');
    await tx.db.insertInto('goals').values(row).execute();
    await this.inbox.add(tx, {
      tenantId: goal.tenantId,
      agentId: goal.agentId,
      taskId: null,
      kind: 'goal',
      title: row.text,
      why: goal.why,
      ref: row.id,
    });
    return goalFromRow(row);
  }

  /** A goal the user sets directly is active at once. */
  async add(tenantId: string, agentId: string, text: string): Promise<Goal> {
    const row = this.#row(tenantId, agentId, text.trim(), 'active');
    await this.db.kysely.insertInto('goals').values(row).execute();
    return goalFromRow(row);
  }

  async update(tenantId: string, id: string, change: UpdateGoal): Promise<Goal> {
    return transaction(this.db, async (tx) => {
      await this.#set(tx, tenantId, id, change);
      const row = await tx.db
        .selectFrom('goals')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('id', '=', id)
        .executeTakeFirst();
      if (!row) throw new GoalNotFoundError();
      return goalFromRow(row);
    });
  }

  #row(tenantId: string, agentId: string, text: string, status: Goal['status']): GoalRow {
    const now = this.clock.now();
    return {
      id: newId(),
      tenant_id: tenantId,
      agent_id: agentId,
      text,
      status,
      created_at: now,
      updated_at: now,
    };
  }

  async #set(tx: Tx, tenantId: string, id: string, change: UpdateGoal): Promise<void> {
    await tx.db
      .updateTable('goals')
      .set({ text: change.text, status: change.status, updated_at: this.clock.now() })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id)
      .execute();
  }

  /** Confirming the inbox proposal activates the goal; anything else retires it. */
  async #decided(tx: Tx, tenantId: string, item: InboxItem): Promise<void> {
    if (!item.ref) return;
    await this.#set(tx, tenantId, item.ref, {
      status: item.status === 'approved' ? 'active' : 'retired',
    });
  }
}
