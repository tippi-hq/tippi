import {
  Attachment,
  type Message,
  MessagePart,
  MessageStatus,
  PermissionMode,
  ReplyStep,
  type Session,
  TaskState,
} from '@tippi/protocol';
import { sql } from 'kysely';
import { z } from 'zod';
import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';
import { parseJson } from '../db/json.js';
import type { MessageRow, SessionRow } from '../db/schema.js';
import { type Tx, transaction } from '../db/transaction.js';
import type { EngineEvents } from '../events.js';
import { newId } from '../ids.js';
import { LiveReplies } from './live-replies.js';

/** A tool step as replies stored it in `parts` before steps had their own column. */
const OldToolPart = z.object({
  type: z.literal('tool'),
  callId: z.string(),
  tool: z.string(),
  label: z.string(),
  state: z.enum(['running', 'done', 'failed']),
});
const Parts = z.array(z.union([MessagePart, OldToolPart]));
const Steps = z.array(ReplyStep);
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
  /** An empty start, such as a reply's: it leaves the chat as read or unread as it was. */
  quiet?: boolean;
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
    unread: Number(row.updated_at) > Number(row.seen_at),
    permissionMode: PermissionMode.nullable().parse(row.permission_mode),
  };
}

/**
 * A reply ending is activity the user may not have seen yet. A failing model ends the reply as
 * failed here; a task that throws waits on the user instead (TaskRunner.onDead), which every app
 * shows as waiting rather than unread.
 */
const FINISHED: readonly Message['status'][] = ['complete', 'failed'];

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
  const parts: MessagePart[] = [];
  // Replies from before showed their steps above the text.
  const oldSteps: ReplyStep[] = [];
  for (const part of parseJson(Parts, row.parts, 'messages.parts')) {
    if (part.type !== 'tool') parts.push(part);
    else {
      const { callId, ...step } = part;
      oldSteps.push({ ...step, id: callId, at: 0, kind: 'other' });
    }
  }
  return {
    id: row.id,
    sessionId: row.session_id,
    author: z.enum(['user', 'agent']).parse(row.author),
    agentId: row.agent_id,
    taskId: row.task_id,
    replyTo: row.reply_to,
    content: row.content,
    parts,
    steps: [...oldSteps, ...parseJson(Steps, row.steps, 'messages.steps')],
    attachments: parseJson(Attachments, row.attachments, 'messages.attachments'),
    status: statusOf(row),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

/** Chat sessions and their messages. */
export class ChatStore {
  readonly live = new LiveReplies();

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
      seen_at: now,
      permission_mode: null,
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
      steps: '[]',
      attachments: JSON.stringify(message.attachments),
      status: message.status,
      created_at: now,
      updated_at: now,
    };
    await tx.db.insertInto('messages').values(row).execute();
    const effect = message.author === 'user' ? 'read' : message.quiet ? 'quiet' : 'news';
    await this.#touch(tx, message.tenantId, message.sessionId, now, effect);
    if (message.author === 'user') {
      await tx.db
        .updateTable('sessions')
        .set({ title: titleFrom(message.content) })
        .where('id', '=', message.sessionId)
        .where('title', '=', UNTITLED)
        .execute();
    }
    await this.#publishSessionOf(tx, message.tenantId, message.sessionId);
    const created = messageFromRow({ ...row, task_state: null });
    this.#publish(tx, message.tenantId, created);
    return created;
  }

  async updateMessage(
    tx: Tx,
    tenantId: string,
    id: string,
    change: Partial<
      Pick<Message, 'content' | 'parts' | 'steps' | 'status' | 'taskId' | 'attachments'>
    >,
  ): Promise<void> {
    const now = this.clock.now();
    // Only a reply that stops streaming is news: a stage replayed after a wait or a crash sets
    // its status again.
    const before = await tx.db
      .selectFrom('messages')
      .select('status')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id)
      .executeTakeFirst();
    await tx.db
      .updateTable('messages')
      .set({
        content: change.content,
        parts: change.parts && JSON.stringify(change.parts),
        steps: change.steps && JSON.stringify(change.steps),
        attachments: change.attachments && JSON.stringify(change.attachments),
        status: change.status,
        task_id: change.taskId,
        updated_at: now,
      })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id)
      .execute();
    const updated = await this.getMessage(tenantId, id, tx);
    if (!updated) return;
    if (before?.status === 'streaming' && change.status && FINISHED.includes(change.status)) {
      await this.#touch(tx, tenantId, updated.sessionId, now, 'news');
      await this.#publishSessionOf(tx, tenantId, updated.sessionId);
    }
    this.#publish(tx, tenantId, updated);
  }

  /** Rename a chat only if it is still called `from`, so a later name is never overwritten. */
  async renameSession(
    tenantId: string,
    sessionId: string,
    from: string,
    to: string,
  ): Promise<void> {
    await transaction(this.db, async (tx) => {
      const result = await tx.db
        .updateTable('sessions')
        .set({ title: to })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', sessionId)
        .where('title', '=', from)
        .executeTakeFirst();
      if (result.numUpdatedRows > 0n) await this.#publishSessionOf(tx, tenantId, sessionId);
    });
  }

  /** The user has seen everything in the chat so far. False if there is no such chat. */
  async markSeen(tenantId: string, sessionId: string): Promise<boolean> {
    return transaction(this.db, async (tx) => {
      const result = await tx.db
        .updateTable('sessions')
        .set((eb) => ({ seen_at: eb.ref('updated_at') }))
        .where('tenant_id', '=', tenantId)
        .where('id', '=', sessionId)
        .executeTakeFirst();
      if (result.numUpdatedRows === 0n) return false;
      await this.#publishSessionOf(tx, tenantId, sessionId);
      return true;
    });
  }

  /** The chat's own mode, or null for its agent's. False if there is no such chat. */
  async setPermissionMode(
    tenantId: string,
    sessionId: string,
    mode: PermissionMode | null,
  ): Promise<boolean> {
    return transaction(this.db, async (tx) => {
      const result = await tx.db
        .updateTable('sessions')
        .set({ permission_mode: mode })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', sessionId)
        .executeTakeFirst();
      if (result.numUpdatedRows === 0n) return false;
      await this.#publishSessionOf(tx, tenantId, sessionId);
      return true;
    });
  }

  async getMessage(tenantId: string, id: string, tx?: Tx): Promise<Message | undefined> {
    const row = await this.#selectMessages(tx)
      .where('messages.tenant_id', '=', tenantId)
      .where('messages.id', '=', id)
      .executeTakeFirst();
    return row ? messageFromRow(row) : undefined;
  }

  /** A chat's messages as the apps show them: a reply being written as it stands now. */
  async listMessages(tenantId: string, sessionId: string): Promise<Message[]> {
    const rows = await this.#selectMessages()
      .where('messages.tenant_id', '=', tenantId)
      .where('messages.session_id', '=', sessionId)
      .orderBy('messages.created_at')
      .orderBy('messages.id')
      .execute();
    return rows.map((row) => this.live.current(messageFromRow(row)));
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

  /**
   * New activity in the chat: the user's own (`read`), an empty start that changes nothing they
   * know (`quiet`), or `news` they haven't seen.
   */
  async #touch(
    tx: Tx,
    tenantId: string,
    sessionId: string,
    now: number,
    effect: 'read' | 'quiet' | 'news',
  ): Promise<void> {
    // Never back: news may already sit a millisecond ahead of the clock (below).
    const latest = sql<number>`case when updated_at > ${now} then updated_at else ${now} end`;
    const change = {
      read: { updated_at: now, seen_at: now },
      quiet: {
        updated_at: latest,
        seen_at: sql<number>`case when seen_at >= updated_at then ${latest} else seen_at end`,
      },
      // Unseen news must pass what the user saw, even within the same millisecond.
      news: {
        updated_at: sql<number>`case when seen_at >= ${now} then seen_at + 1 else ${now} end`,
      },
    }[effect];
    await tx.db
      .updateTable('sessions')
      .set(change)
      .where('tenant_id', '=', tenantId)
      .where('id', '=', sessionId)
      .execute();
  }

  async #publishSessionOf(tx: Tx, tenantId: string, sessionId: string): Promise<void> {
    const session = await this.getSession(tenantId, sessionId, tx);
    if (session) this.#publishSession(tx, tenantId, session);
  }

  #publishSession(tx: Tx, tenantId: string, session: Session): void {
    tx.afterCommit(() => this.events.emit({ tenantId, event: { type: 'session', session } }));
  }

  #publish(tx: Tx, tenantId: string, message: Message): void {
    tx.afterCommit(() =>
      this.events.emit({
        tenantId,
        event: { type: 'message', message: this.live.current(message) },
      }),
    );
  }
}
