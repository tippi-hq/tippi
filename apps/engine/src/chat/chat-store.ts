import {
  Attachment,
  type ChatAssignedPart,
  type Message,
  MessagePart,
  MessageStatus,
  PermissionMode,
  ReplyStep,
  type Session,
  TaskState,
  type UpdateSession,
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
import { forgetChats } from '../preferences.js';
import { ChatError } from './chat-error.js';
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

/** How many chats, and how many archived ones, the apps are sent. */
export const LIST_LIMIT = 200;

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
  sendId?: string;
  /** An empty start, such as a reply's: it leaves the chat as read or unread as it was. */
  quiet?: boolean;
  /** Cards and run headers; tool steps are added as the reply is written. */
  parts?: MessagePart[];
}

/**
 * A change of the chat's agent that waits for the reply under way, or the user's word that the chat
 * stays with the agent it has.
 */
export const PendingAssignment = z.object({
  agentId: z.string(),
  /** The user's last message that settled it, which a new agent starts on. */
  messageId: z.string().optional(),
  /** An ID made as the user picked the agent in the chat: messages sent before it don't change that. */
  picked: z.string().optional(),
});
export type PendingAssignment = z.infer<typeof PendingAssignment>;

const pendingAssignment = (column: string | null): PendingAssignment | undefined =>
  column === null ? undefined : parseJson(PendingAssignment, column, 'sessions.pending_assignment');

type MessageWithTask = MessageRow & { task_state: string | null };

function sessionFromRow(row: SessionRow): Session {
  const pending = pendingAssignment(row.pending_assignment);
  return {
    id: row.id,
    projectId: row.project_id,
    agentId: row.agent_id,
    pendingAgentId: pending && pending.agentId !== row.agent_id ? pending.agentId : null,
    title: row.title,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    unread: Number(row.updated_at) > Number(row.seen_at),
    permissionMode: PermissionMode.nullable().parse(row.permission_mode),
    archivedAt: row.archived_at === null ? null : Number(row.archived_at),
    // An older engine, back after a failed update, archives a chat without unpinning it.
    pinnedAt: row.pinned_at === null || row.archived_at !== null ? null : Number(row.pinned_at),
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
    ...(row.send_id !== null && { sendId: row.send_id }),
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
    session: { tenantId: string; projectId: string; agentId: string; title: string },
  ): Promise<Session> {
    const now = this.clock.now();
    const row: SessionRow = {
      id: newId(),
      tenant_id: session.tenantId,
      project_id: session.projectId,
      agent_id: session.agentId,
      title: session.title,
      created_at: now,
      updated_at: now,
      seen_at: now,
      permission_mode: null,
      archived_at: null,
      unarchived_at: null,
      pinned_at: null,
      pending_assignment: null,
    };
    await tx.db.insertInto('sessions').values(row).execute();
    const created = sessionFromRow(row);
    this.#publishSession(tx, session.tenantId, created);
    return created;
  }

  /**
   * The latest chats, of one agent or project if asked, with every pinned one and older ones still
   * unread, which their projects show (TP-337, #17). Then the latest archived ones. Neither pinned
   * nor archived chats take the place of others, and the archived ones' open tabs still know them.
   */
  async listSessions(
    tenantId: string,
    filter: { agentId?: string; projectId?: string } = {},
  ): Promise<Session[]> {
    const chats = (archived: boolean) => {
      let select = this.db.kysely
        .selectFrom('sessions')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('archived_at', archived ? 'is not' : 'is', null)
        .orderBy('updated_at', 'desc');
      if (filter.agentId) select = select.where('agent_id', '=', filter.agentId);
      if (filter.projectId) select = select.where('project_id', '=', filter.projectId);
      return select;
    };
    const [latest, kept, archived] = await Promise.all([
      chats(false).where('pinned_at', 'is', null).limit(LIST_LIMIT).execute(),
      chats(false)
        .where((eb) =>
          eb.or([eb('updated_at', '>', eb.ref('seen_at')), eb('pinned_at', 'is not', null)]),
        )
        .execute(),
      chats(true).limit(LIST_LIMIT).execute(),
    ]);
    const listed = new Map([...latest, ...kept].map((row) => [row.id, row]));
    const open = [...listed.values()].sort((a, b) => Number(b.updated_at) - Number(a.updated_at));
    return [...open, ...archived].map(sessionFromRow);
  }

  /**
   * Rename the chat, archive it or bring it back, or pin or unpin it. None is activity: the chat
   * keeps its time and read state. Undefined if there is no such chat.
   */
  async updateSession(
    tenantId: string,
    id: string,
    change: UpdateSession,
  ): Promise<Session | undefined> {
    return transaction(this.db, async (tx) => {
      // Held, so a chat archived and pinned at once can't end up both.
      const current = await this.lockSession(tx, tenantId, id);
      if (!current) return undefined;
      const now = this.clock.now();
      // Archiving an archived chat keeps the time it was first archived.
      const archivedAt = change.archived ? (current.archivedAt ?? now) : null;
      const unarchiving = change.archived === false && current.archivedAt !== null;
      const isArchived = change.archived ?? current.archivedAt !== null;
      if (change.pinned && isArchived) {
        throw new ChatError('This chat is archived. Unarchive it to pin it.', 'conflict');
      }
      const isPinned = !isArchived && (change.pinned ?? current.pinnedAt !== null);
      const unpinning = change.pinned === false && current.pinnedAt !== null;
      await tx.db
        .updateTable('sessions')
        .set({
          title: change.title,
          archived_at: change.archived === undefined ? undefined : archivedAt,
          // Unpinned after a long quiet, a chat would otherwise be archived within the hour.
          unarchived_at: unarchiving || unpinning ? now : undefined,
          // Pinning a pinned chat keeps its place.
          pinned_at: isPinned ? (current.pinnedAt ?? now) : null,
        })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', id)
        .execute();
      const updated = await this.getSession(tenantId, id, tx);
      if (updated) this.#publishSession(tx, tenantId, updated);
      return updated;
    });
  }

  /** Archive the chat in the caller's transaction, as auto-archive does (TP-246). */
  async archiveIn(tx: Tx, tenantId: string, id: string): Promise<void> {
    await tx.db
      .updateTable('sessions')
      .set({ archived_at: this.clock.now(), pinned_at: null })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id)
      .execute();
    await this.#publishSessionOf(tx, tenantId, id);
  }

  /** Delete the chat with its messages, approval requests and the answers that held in it. */
  async deleteSession(tx: Tx, tenantId: string, id: string): Promise<void> {
    // Messages, then the chat, then what else it holds: the order a reply finishing and an answer
    // being given take them in, so none of them can deadlock with this. Deleting the chat waits
    // out work holding it (see lockSession); what that work added is deleted after.
    await this.lockMessages(tx, tenantId, { sessionId: id });
    const deleted = await tx.db
      .deleteFrom('sessions')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id)
      .executeTakeFirst();
    for (const table of ['approvals', 'chat_permissions', 'messages'] as const) {
      await tx.db
        .deleteFrom(table)
        .where('tenant_id', '=', tenantId)
        .where('session_id', '=', id)
        .execute();
    }
    if (deleted.numDeletedRows === 0n) return;
    await forgetChats(tx, this.clock.now(), tenantId, [id]);
    tx.afterCommit(() =>
      this.events.emit({ tenantId, event: { type: 'session.deleted', sessionId: id } }),
    );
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

  /**
   * Read the chat and hold it until the transaction ends, so work can't start in a chat being
   * deleted: deleting waits for the hold, and a read that waited on a delete finds no chat.
   */
  async lockSession(tx: Tx, tenantId: string, id: string): Promise<Session | undefined> {
    let query = tx.db
      .selectFrom('sessions')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id);
    // Not a shared hold: the holder updates the chat's row as it posts, and two shared holders
    // doing so would deadlock. SQLite runs one transaction at a time, which is the hold.
    if (this.db.kind === 'postgres') query = query.forNoKeyUpdate();
    const row = await query.executeTakeFirst();
    return row ? sessionFromRow(row) : undefined;
  }

  /**
   * Hold these messages until the transaction ends, taken oldest first: work that changes several
   * of a chat's messages takes them in this one order, so it can't deadlock with other such work.
   */
  async lockMessages(
    tx: Tx,
    tenantId: string,
    which: { sessionId: string } | { ids: string[] },
  ): Promise<void> {
    // SQLite runs one transaction at a time.
    if (this.db.kind !== 'postgres') return;
    let query = tx.db.selectFrom('messages').select('id').where('tenant_id', '=', tenantId);
    query =
      'sessionId' in which
        ? query.where('session_id', '=', which.sessionId)
        : query.where('id', 'in', which.ids);
    await query.orderBy('created_at').orderBy('id').forUpdate().execute();
  }

  /** The message sent with this ID and the reply to it, if it is here already. */
  async findSent(
    tx: Tx,
    tenantId: string,
    sessionId: string,
    sendId: string,
  ): Promise<{ message: Message; reply: Message } | undefined> {
    const sent = await tx.db
      .selectFrom('messages')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', sessionId)
      .where('send_id', '=', sendId)
      .executeTakeFirst();
    if (!sent) return undefined;
    const answered = await tx.db
      .selectFrom('messages')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('reply_to', '=', sent.id)
      .orderBy('created_at')
      .orderBy('id')
      .executeTakeFirst();
    const message = await this.getMessage(tenantId, sent.id, tx);
    const reply = answered && (await this.getMessage(tenantId, answered.id, tx));
    return message && reply ? { message, reply: this.live.current(reply) } : undefined;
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
      send_id: message.sendId ?? null,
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
      Pick<Message, 'content' | 'parts' | 'steps' | 'status' | 'taskId' | 'agentId' | 'attachments'>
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
        agent_id: change.agentId,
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

  /** The change of agent waiting in the chat, if any. */
  async pendingAssignment(
    tx: Tx,
    tenantId: string,
    sessionId: string,
  ): Promise<PendingAssignment | undefined> {
    const row = await tx.db
      .selectFrom('sessions')
      .select('pending_assignment')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', sessionId)
      .executeTakeFirst();
    return pendingAssignment(row?.pending_assignment ?? null);
  }

  async setPendingAssignment(
    tx: Tx,
    tenantId: string,
    sessionId: string,
    pending: PendingAssignment,
  ): Promise<void> {
    await this.#setAssignment(tx, tenantId, sessionId, {
      pending_assignment: JSON.stringify(pending),
    });
  }

  /** The chat is `agentId`'s from now on, with no change waiting. */
  async setAgent(tx: Tx, tenantId: string, sessionId: string, agentId: string): Promise<void> {
    await this.#setAssignment(tx, tenantId, sessionId, {
      agent_id: agentId,
      pending_assignment: null,
    });
  }

  async #setAssignment(
    tx: Tx,
    tenantId: string,
    sessionId: string,
    change: Partial<Pick<SessionRow, 'agent_id' | 'pending_assignment'>>,
  ): Promise<void> {
    await tx.db
      .updateTable('sessions')
      .set(change)
      .where('tenant_id', '=', tenantId)
      .where('id', '=', sessionId)
      .execute();
    await this.#publishSessionOf(tx, tenantId, sessionId);
  }

  /** The first change of the chat's agent since `id`, a message's or a job's, was made. */
  async assignedSince(
    tenantId: string,
    sessionId: string,
    id: string,
    tx?: Tx,
  ): Promise<ChatAssignedPart | undefined> {
    const later = await (tx?.db ?? this.db.kysely)
      .selectFrom('messages')
      .select('parts')
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', sessionId)
      .where('id', '>', id)
      .where('parts', 'like', '%"chat-assigned"%')
      .orderBy('id')
      .execute();
    return later
      .flatMap(({ parts }) => parseJson(Parts, parts, 'messages.parts'))
      .filter((part) => part.type === 'chat-assigned')
      .find((part) => part.taken);
  }

  /** The chat now belongs to another project; its tasks go with it. */
  async moveSession(tx: Tx, tenantId: string, sessionId: string, projectId: string): Promise<void> {
    await tx.db
      .updateTable('sessions')
      .set({ project_id: projectId })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', sessionId)
      .execute();
    await tx.db
      .updateTable('tasks')
      .set({ project_id: projectId })
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', sessionId)
      .execute();
    await this.#publishSessionOf(tx, tenantId, sessionId);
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
