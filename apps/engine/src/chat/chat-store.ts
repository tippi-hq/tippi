import {
  Attachment,
  type Message,
  MessagePart,
  MessageStatus,
  type Session,
  TaskState,
} from '@tippi/protocol';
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

/** A new chat's title until its first message names it. */
export const UNTITLED = 'New chat';
const TITLE_LENGTH = 60;

/** The first line of the user's first message, shortened: the chat's name in the sidebar. */
export function titleFrom(content: string): string {
  const line = content.trim().split('\n')[0]?.replace(/\s+/g, ' ') ?? '';
  if (line.length <= TITLE_LENGTH) return line || UNTITLED;
  return `${line.slice(0, TITLE_LENGTH - 1).trimEnd()}…`;
}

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
  /** Cards and run headers; tool steps are added as the reply is written. */
  parts?: MessagePart[];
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
    const created = sessionFromRow(row);
    this.#publishSession(tx, session.tenantId, created);
    return created;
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
      parts: JSON.stringify(message.parts ?? []),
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
    if (message.author === 'user') {
      await tx.db
        .updateTable('sessions')
        .set({ title: titleFrom(message.content) })
        .where('id', '=', message.sessionId)
        .where('title', '=', UNTITLED)
        .execute();
    }
    const session = await this.getSession(message.tenantId, message.sessionId, tx);
    if (session) this.#publishSession(tx, message.tenantId, session);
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

  #publishSession(tx: Tx, tenantId: string, session: Session): void {
    tx.afterCommit(() => this.events.emit({ tenantId, event: { type: 'session', session } }));
  }

  #publish(tx: Tx, tenantId: string, message: Message): void {
    tx.afterCommit(() => this.events.emit({ tenantId, event: { type: 'message', message } }));
  }
}
