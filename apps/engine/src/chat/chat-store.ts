import {
  Attachment,
  type Message,
  MessagePart,
  MessageStatus,
  type Session,
  TaskState,
} from '@dotkin/protocol';
import { z } from 'zod';
import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';
import { parseJson } from '../db/json.js';
import type { MessageRow, SessionRow } from '../db/schema.js';
import type { Tx } from '../db/transaction.js';
import type { EngineEvents } from '../events.js';
import { newId } from '../ids.js';

const Parts = z.array(MessagePart);
const Attachments = z.array(Attachment);

/** How many earlier messages a reply sees: the conversation is shared context (CHAT-1). */
const HISTORY_LIMIT = 50;

export interface NewMessage {
  /** Preset when the caller needs the ID first; IDs must still be created in message order. */
  id?: string;
  tenantId: string;
  sessionId: string;
  author: Message['author'];
  agentId: string | null;
  taskId: string | null;
  replyTo: string | null;
  content: string;
  attachments: Attachment[];
  status: Message['status'];
}

type MessageWithTask = MessageRow & { task_state: string | null };

function sessionFromRow(row: SessionRow): Session {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    agentId: row.agent_id,
    title: row.title,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

/**
 * A reply still marked streaming whose task has ended without finishing was stopped or failed.
 * Deriving that here keeps the task the single source of truth, even across a crash.
 */
function statusOf(row: MessageWithTask): Message['status'] {
  const status = MessageStatus.parse(row.status);
  if (status !== 'streaming' || row.task_state === null) return status;
  const state = TaskState.parse(row.task_state);
  if (state === 'discarded') return 'stopped';
  if (state === 'failed' || state === 'expired') return 'failed';
  return status;
}

function messageFromRow(row: MessageWithTask): Message {
  return {
    id: row.id,
    sessionId: row.session_id,
    author: z.enum(['user', 'agent']).parse(row.author),
    agentId: row.agent_id,
    taskId: row.task_id,
    replyTo: row.reply_to,
    content: row.content,
    parts: parseJson(Parts, row.parts, 'messages.parts'),
    attachments: parseJson(Attachments, row.attachments, 'messages.attachments'),
    status: statusOf(row),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

/** Chat sessions and their messages. */
export class ChatStore {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly events: EngineEvents,
  ) {}

  async createSession(
    tx: Tx,
    session: { tenantId: string; workspaceId: string; agentId: string; title: string },
  ): Promise<Session> {
    const now = this.clock.now();
    const row: SessionRow = {
      id: newId(),
      tenant_id: session.tenantId,
      workspace_id: session.workspaceId,
      agent_id: session.agentId,
      title: session.title,
      created_at: now,
      updated_at: now,
    };
    await tx.db.insertInto('sessions').values(row).execute();
    return sessionFromRow(row);
  }

  async listSessions(tenantId: string, agentId?: string): Promise<Session[]> {
    let select = this.db.kysely
      .selectFrom('sessions')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .orderBy('updated_at', 'desc')
      .limit(200);
    if (agentId) select = select.where('agent_id', '=', agentId);
    return (await select.execute()).map(sessionFromRow);
  }

  async getSession(tenantId: string, id: string, tx?: Tx): Promise<Session | undefined> {
    const row = await (tx?.db ?? this.db.kysely)
      .selectFrom('sessions')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id)
      .executeTakeFirst();
    return row ? sessionFromRow(row) : undefined;
  }

  async insertMessage(tx: Tx, message: NewMessage): Promise<Message> {
    const now = this.clock.now();
    const row: MessageRow = {
      id: message.id ?? newId(),
      tenant_id: message.tenantId,
      session_id: message.sessionId,
      author: message.author,
      agent_id: message.agentId,
      task_id: message.taskId,
      reply_to: message.replyTo,
      content: message.content,
      parts: '[]',
      attachments: JSON.stringify(message.attachments),
      status: message.status,
      created_at: now,
      updated_at: now,
    };
    await tx.db.insertInto('messages').values(row).execute();
    await tx.db
      .updateTable('sessions')
      .set({ updated_at: now })
      .where('id', '=', message.sessionId)
      .execute();
    const created = messageFromRow({ ...row, task_state: null });
    this.#publish(tx, message.tenantId, created);
    return created;
  }

  async updateMessage(
    tx: Tx,
    tenantId: string,
    id: string,
    change: Partial<Pick<Message, 'content' | 'parts' | 'status' | 'taskId' | 'attachments'>>,
  ): Promise<void> {
    await tx.db
      .updateTable('messages')
      .set({
        content: change.content,
        parts: change.parts && JSON.stringify(change.parts),
        attachments: change.attachments && JSON.stringify(change.attachments),
        status: change.status,
        task_id: change.taskId,
        updated_at: this.clock.now(),
      })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id)
      .execute();
    const updated = await this.getMessage(tenantId, id, tx);
    if (updated) this.#publish(tx, tenantId, updated);
  }

  async getMessage(tenantId: string, id: string, tx?: Tx): Promise<Message | undefined> {
    const row = await this.#selectMessages(tx)
      .where('messages.tenant_id', '=', tenantId)
      .where('messages.id', '=', id)
      .executeTakeFirst();
    return row ? messageFromRow(row) : undefined;
  }

  async listMessages(tenantId: string, sessionId: string): Promise<Message[]> {
    const rows = await this.#selectMessages()
      .where('messages.tenant_id', '=', tenantId)
      .where('messages.session_id', '=', sessionId)
      .orderBy('messages.created_at')
      .orderBy('messages.id')
      .execute();
    return rows.map(messageFromRow);
  }

  /** The messages before `messageId`, oldest first, for the model's context. */
  async history(tenantId: string, sessionId: string, messageId: string): Promise<Message[]> {
    const rows = await this.#selectMessages()
      .where('messages.tenant_id', '=', tenantId)
      .where('messages.session_id', '=', sessionId)
      .where('messages.id', '<', messageId)
      .orderBy('messages.id', 'desc')
      .limit(HISTORY_LIMIT)
      .execute();
    return rows.map(messageFromRow).reverse();
  }

  #selectMessages(tx?: Tx) {
    return (tx?.db ?? this.db.kysely)
      .selectFrom('messages')
      .leftJoin('tasks', 'tasks.id', 'messages.task_id')
      .selectAll('messages')
      .select('tasks.state as task_state');
  }

  #publish(tx: Tx, tenantId: string, message: Message): void {
    tx.afterCommit(() => this.events.emit({ tenantId, event: { type: 'message', message } }));
  }
}
