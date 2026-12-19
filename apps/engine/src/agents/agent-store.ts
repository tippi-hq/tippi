import {
  Access,
  type Agent,
  AgentStatus,
  type AgentUsage,
  type HireAgent,
  ModelChoice,
  PermissionMode,
  type Session,
  type UpdateAgent,
  Usage,
} from '@tippi/protocol';
import { sql } from 'kysely';
import { z } from 'zod';
import type { ChatStore } from '../chat/chat-store.js';
import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';
import { parseJson } from '../db/json.js';
import type { AgentRow } from '../db/schema.js';
import { type Tx, transaction } from '../db/transaction.js';
import { newId } from '../ids.js';
import type { Role } from './roles.js';

const DEFAULT_WORKSPACE = 'Home';
const Models = z.array(ModelChoice);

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
    manager: row.manager,
    models: parseJson(Models, row.models, 'agents.models'),
    permissionMode: PermissionMode.nullable().parse(row.permission_mode),
    status: AgentStatus.parse(row.status),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

/** Hire, edit, pause and fire agents (AGT-1). */
export class AgentStore {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly chat: ChatStore,
    private readonly roles: () => Promise<readonly Role[]>,
    /** Models for a hire that names none. */
    private readonly defaultModels: (tenantId: string) => Promise<ModelChoice[]>,
  ) {}

  /**
   * Hire from a role (or from scratch). Every field defaults from the role. The agent opens a
   * session with its greeting, so the user lands in a conversation (J2).
   */
  async hire(tenantId: string, input: HireAgent): Promise<{ agent: Agent; session: Session }> {
    const role = input.roleId ? await this.#role(input.roleId) : undefined;
    const name = input.name ?? role?.agentName;
    const jobDescription = input.jobDescription ?? role?.jobDescription;
    if (!name || !jobDescription) {
      throw new HireError('An agent hired without a role needs a name and a job description');
    }
    const models = input.models ?? (await this.defaultModels(tenantId));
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
        manager: 'user',
        models: JSON.stringify(models),
        permission_mode: null,
        status: 'active',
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
        // Hiring opens this chat: a new team is not a wall of unread chats.
        quiet: true,
      });
      const agent = agentFromRow(row);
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
      await tx.db
        .updateTable('agents')
        .set({
          name: change.name,
          job_description: change.jobDescription,
          access: change.access && JSON.stringify(change.access),
          models: change.models && JSON.stringify(change.models),
          permission_mode: change.permissionMode,
          status: change.status,
          updated_at: this.clock.now(),
        })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', id)
        .where('status', '!=', 'fired')
        .execute();
      return this.get(tenantId, id, tx);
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
    return {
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
