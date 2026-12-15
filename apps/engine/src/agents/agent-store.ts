import {
  Access,
  type Agent,
  AgentStatus,
  type AgentUsage,
  Authority,
  Budget,
  type HireAgent,
  MonthlyLimit,
  type Session,
  type UpdateAgent,
  Usage,
} from '@dotkin/protocol';
import { sql } from 'kysely';
import type { ChatStore } from '../chat/chat-store.js';
import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';
import { parseJson } from '../db/json.js';
import type { AgentRow } from '../db/schema.js';
import { type Tx, transaction } from '../db/transaction.js';
import { newId } from '../ids.js';
import type { Role } from './roles.js';

/** First-week shadow mode (PRO-2): the agent reports what it would do; nothing external runs. */
export const SHADOW_MS = 7 * 24 * 60 * 60 * 1000;

const DEFAULT_WORKSPACE = 'Home';

/** Start of the calendar month `at` falls in, in the engine's local time zone. */
export function monthStart(at: number): number {
  const date = new Date(at);
  return new Date(date.getFullYear(), date.getMonth(), 1).getTime();
}

/** A hire request that can't be filled: an unknown role, or missing fields with no role. */
export class HireError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HireError';
  }
}

export function agentFromRow(row: AgentRow): Agent {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    roleId: row.role_id,
    roleVersion: row.role_version,
    name: row.name,
    jobDescription: row.job_description,
    access: parseJson(Access, row.access, 'agents.access'),
    authority: parseJson(Authority, row.authority, 'agents.authority'),
    manager: row.manager,
    budget: parseJson(Budget, row.budget, 'agents.budget'),
    monthlyLimit: parseJson(MonthlyLimit, row.monthly_limit, 'agents.monthly_limit'),
    model: row.model,
    fallbackModel: row.fallback_model,
    status: AgentStatus.parse(row.status),
    shadowUntil: row.shadow_until === null ? null : Number(row.shadow_until),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

/** Hire, edit, pause and fire agents (AGT-1). */
export class AgentStore {
  /** Runs inside the hire's transaction, e.g. to propose the role's standing goals. */
  onHired:
    | ((tx: Tx, tenantId: string, agent: Agent, role: Role | undefined) => Promise<void>)
    | undefined;
  /** Runs inside an update that grants the agent connectors it didn't have. */
  onGranted:
    | ((tx: Tx, tenantId: string, agent: Agent, connectorKeys: string[]) => Promise<void>)
    | undefined;

  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly chat: ChatStore,
    private readonly roles: () => Promise<readonly Role[]>,
  ) {}

  /**
   * Hire from a role (or from scratch). Every field defaults from the role. The agent opens a
   * session with its greeting, so the user lands in a conversation (J2).
   */
  async hire(tenantId: string, input: HireAgent): Promise<{ agent: Agent; session: Session }> {
    const role = input.roleId ? await this.#role(input.roleId) : undefined;
    const name = input.name ?? role?.name;
    const jobDescription = input.jobDescription ?? role?.jobDescription;
    if (!name || !jobDescription) {
      throw new HireError('An agent hired without a role needs a name and a job description');
    }
    const now = this.clock.now();
    return transaction(this.db, async (tx) => {
      const workspaceId = await this.#defaultWorkspace(tx, tenantId);
      const row: AgentRow = {
        id: newId(),
        tenant_id: tenantId,
        workspace_id: workspaceId,
        role_id: role?.id ?? null,
        role_version: role?.version ?? null,
        name,
        job_description: jobDescription,
        access: JSON.stringify(input.access ?? role?.access ?? { connectors: [], tools: [] }),
        authority: JSON.stringify(input.authority ?? role?.authority ?? {}),
        manager: 'user',
        budget: JSON.stringify(input.budget ?? role?.budget ?? {}),
        monthly_limit: JSON.stringify(input.monthlyLimit ?? {}),
        model: input.model ?? role?.model.preferred ?? 'smart',
        fallback_model:
          input.fallbackModel === undefined ? (role?.model.fallback ?? null) : input.fallbackModel,
        status: 'active',
        shadow_until: input.skipShadow ? null : now + SHADOW_MS,
        created_at: now,
        updated_at: now,
      };
      await tx.db.insertInto('agents').values(row).execute();
      const session = await this.chat.createSession(tx, {
        tenantId,
        workspaceId,
        agentId: row.id,
        title: `Getting started with ${name}`,
      });
      await this.chat.insertMessage(tx, {
        tenantId,
        sessionId: session.id,
        author: 'agent',
        agentId: row.id,
        taskId: null,
        replyTo: null,
        content: role?.greeting ?? `Hi, I'm ${name}. What should I work on first?`,
        attachments: [],
        status: 'complete',
      });
      const agent = agentFromRow(row);
      await this.onHired?.(tx, tenantId, agent, role);
      return { agent, session };
    });
  }

  async list(tenantId: string): Promise<Agent[]> {
    const rows = await this.db.kysely
      .selectFrom('agents')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('status', '!=', 'fired')
      .orderBy('created_at')
      .execute();
    return rows.map(agentFromRow);
  }

  async get(tenantId: string, id: string, tx?: Tx): Promise<Agent | undefined> {
    const row = await (tx?.db ?? this.db.kysely)
      .selectFrom('agents')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id)
      .executeTakeFirst();
    return row ? agentFromRow(row) : undefined;
  }

  async update(tenantId: string, id: string, change: UpdateAgent): Promise<Agent | undefined> {
    return transaction(this.db, async (tx) => {
      const before = await this.get(tenantId, id, tx);
      await tx.db
        .updateTable('agents')
        .set({
          name: change.name,
          job_description: change.jobDescription,
          access: change.access && JSON.stringify(change.access),
          authority: change.authority && JSON.stringify(change.authority),
          budget: change.budget && JSON.stringify(change.budget),
          monthly_limit: change.monthlyLimit && JSON.stringify(change.monthlyLimit),
          model: change.model,
          fallback_model: change.fallbackModel,
          status: change.status,
          shadow_until:
            change.shadow === undefined
              ? undefined
              : change.shadow
                ? this.clock.now() + SHADOW_MS
                : null,
          updated_at: this.clock.now(),
        })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', id)
        .where('status', '!=', 'fired')
        .execute();
      const agent = await this.get(tenantId, id, tx);
      const granted = (agent?.access.connectors ?? []).filter(
        (key) => !before?.access.connectors.includes(key),
      );
      if (agent && granted.length > 0) await this.onGranted?.(tx, tenantId, agent, granted);
      return agent;
    });
  }

  /** Firing keeps the record, so history and usage stay readable (AGT-4). */
  async fire(tenantId: string, id: string): Promise<void> {
    await this.db.kysely
      .updateTable('agents')
      .set({ status: 'fired', updated_at: this.clock.now() })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id)
      .execute();
  }

  /** Tokens and cost of model calls since `since`. */
  async spentSince(
    tenantId: string,
    id: string,
    since: number,
  ): Promise<{ tokens: number; costMicros: number }> {
    const spent = await this.db.kysely
      .selectFrom('usage_records')
      .select([
        sql<string | number | null>`sum(input_tokens + output_tokens)`.as('tokens'),
        sql<string | number | null>`sum(cost_micros)`.as('cost_micros'),
      ])
      .where('tenant_id', '=', tenantId)
      .where('agent_id', '=', id)
      .where('created_at', '>=', since)
      .executeTakeFirstOrThrow();
    return { tokens: Number(spent.tokens ?? 0), costMicros: Number(spent.cost_micros ?? 0) };
  }

  /** Tokens and cost from model calls; tasks and time from the agent's top-level tasks (AGT-4). */
  async usage(tenantId: string, id: string): Promise<AgentUsage> {
    const calls = await this.db.kysely
      .selectFrom('usage_records')
      .select([
        sql<string | number | null>`sum(input_tokens)`.as('input_tokens'),
        sql<string | number | null>`sum(output_tokens)`.as('output_tokens'),
        sql<string | number | null>`sum(cost_micros)`.as('cost_micros'),
      ])
      .where('tenant_id', '=', tenantId)
      .where('agent_id', '=', id)
      .executeTakeFirstOrThrow();
    const tasks = await this.db.kysely
      .selectFrom('tasks')
      .select('usage')
      .where('tenant_id', '=', tenantId)
      .where('agent_id', '=', id)
      .where('parent_id', 'is', null)
      .execute();
    const thisMonth = await this.spentSince(tenantId, id, monthStart(this.clock.now()));
    return {
      thisMonth,
      inputTokens: Number(calls.input_tokens ?? 0),
      outputTokens: Number(calls.output_tokens ?? 0),
      costMicros: Number(calls.cost_micros ?? 0),
      tasks: tasks.length,
      timeMs: tasks.reduce(
        (total, task) => total + parseJson(Usage, task.usage, 'tasks.usage').timeMs,
        0,
      ),
    };
  }

  /** Whether the agent has spent its monthly limit: a hard stop for new model work (SAFE-3). */
  async monthlyLimitReached(tenantId: string, agent: Agent): Promise<boolean> {
    const { tokens, costMicros } = agent.monthlyLimit;
    if (tokens === undefined && costMicros === undefined) return false;
    const spent = await this.spentSince(tenantId, agent.id, monthStart(this.clock.now()));
    return (
      (tokens !== undefined && spent.tokens >= tokens) ||
      (costMicros !== undefined && spent.costMicros >= costMicros)
    );
  }

  async #role(roleId: string): Promise<Role> {
    const role = (await this.roles()).find((candidate) => candidate.id === roleId);
    if (!role) throw new HireError(`No role "${roleId}"`);
    return role;
  }

  async #defaultWorkspace(tx: Tx, tenantId: string): Promise<string> {
    const existing = await tx.db
      .selectFrom('workspaces')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .orderBy('created_at')
      .executeTakeFirst();
    if (existing) return existing.id;
    const now = this.clock.now();
    const id = newId();
    await tx.db
      .insertInto('workspaces')
      .values({
        id,
        tenant_id: tenantId,
        name: DEFAULT_WORKSPACE,
        created_at: now,
        updated_at: now,
      })
      .execute();
    return id;
  }
}
