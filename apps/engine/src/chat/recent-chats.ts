import {
  type ChatActivity,
  chatActivityOf,
  FINAL_TASK_STATES,
  type RecentChat,
  type RecentChatsLine,
  type ServerEvent,
  type ToolStep,
} from '@tippi/protocol';
import type { Db } from '../db/database.js';
import type { EngineEvents } from '../events.js';
import { log } from '../log.js';
import { excerpt } from '../notifications/notices.js';
import { type StoredTask, taskFromRow } from '../tasks/task-store.js';
import type { Approvals } from './approvals.js';

/** How many chats the menu bar lists. */
export const RECENT_CHATS = 10;

const RANK: readonly RecentChat['status'][] = ['waiting', 'running', 'unread', 'idle'];

/** Events that can change which chats are listed, their order or their step. */
const CHANGES: ReadonlySet<ServerEvent['type']> = new Set([
  'task',
  'session',
  'session.deleted',
  'approval',
  'message.step',
]);

/** Waiting on the user first, then working, then unread, then the rest; newest first in each. */
export function rankChats(chats: readonly RecentChat[]): RecentChat[] {
  return chats
    .toSorted(
      (a, b) => RANK.indexOf(a.status) - RANK.indexOf(b.status) || b.updatedAt - a.updatedAt,
    )
    .slice(0, RECENT_CHATS);
}

export interface RecentChatsDeps {
  db: Db;
  events: EngineEvents;
  approvals: Pick<Approvals, 'get'>;
}

/** What a chat's unfinished tasks say about it: the task that decides its status, and that status. */
interface Busy {
  activity: ChatActivity;
  task: StoredTask;
}

/** The Mac menu bar's list of chats (APP-1), sent again whenever it changes. */
export class RecentChats {
  /**
   * Running tool calls by message and call, oldest first, from live activity: a reply stores its
   * steps only once it ends. Empty after a restart until the next call starts.
   */
  readonly #calls = new Map<string, { sessionId: string; messageId: string; label: string }>();
  #sent = '';
  #refreshing: Promise<void> | undefined;
  #again = false;
  /** The tenant and channel `start` was given. */
  #target: { tenantId: string; deliver: (line: RecentChatsLine) => void } | undefined;

  constructor(private readonly deps: RecentChatsDeps) {}

  /** Deliver this tenant's list now and after every change, until the returned function is called. */
  start(tenantId: string, deliver: (line: RecentChatsLine) => void): () => void {
    this.#target = { tenantId, deliver };
    const unsubscribe = this.deps.events.subscribe(({ tenantId: eventTenant, event }) => {
      if (eventTenant !== tenantId || !CHANGES.has(event.type)) return;
      if (event.type === 'message.step') {
        // Only tool calls name what a chat is doing.
        if (event.step.type !== 'tool') return;
        this.#track(event.sessionId, event.messageId, event.step);
      }
      this.refresh();
    });
    this.refresh();
    return () => {
      unsubscribe();
      this.#target = undefined;
    };
  }

  /**
   * Send the list again if it changed. Events call this; so do changes that raise none, such as
   * an agent's new name. One refresh runs at a time; changes during one fold into one more pass.
   */
  refresh(): void {
    const target = this.#target;
    if (!target) return;
    if (this.#refreshing) {
      this.#again = true;
      return;
    }
    this.#refreshing = (async () => {
      try {
        do {
          this.#again = false;
          const chats = await this.list(target.tenantId);
          const line = JSON.stringify(chats);
          if (line === this.#sent) continue;
          this.#sent = line;
          target.deliver({ event: 'chats', chats });
        } while (this.#again);
      } finally {
        // In the same turn as the last check of #again, so no request falls between the two.
        this.#refreshing = undefined;
      }
    })().catch((error: unknown) => log.error('recent_chats.failed', error));
  }

  /** The chats to list, ranked, at most `RECENT_CHATS`. */
  async list(tenantId: string): Promise<RecentChat[]> {
    const busy = await this.#busy(tenantId);
    const sessions = this.deps.db.kysely
      .selectFrom('sessions')
      .innerJoin('agents', 'agents.id', 'sessions.agent_id')
      .selectAll('sessions')
      .select('agents.name as agent_name')
      .where('sessions.tenant_id', '=', tenantId)
      .where('sessions.archived_at', 'is', null)
      .orderBy('sessions.updated_at', 'desc');
    // Busy chats come first however old; unread ones before the rest.
    const [recent, unread, active] = await Promise.all([
      sessions.limit(RECENT_CHATS).execute(),
      sessions
        .whereRef('sessions.updated_at', '>', 'sessions.seen_at')
        .limit(RECENT_CHATS)
        .execute(),
      busy.size > 0 ? sessions.where('sessions.id', 'in', [...busy.keys()]).execute() : [],
    ]);
    const rows = new Map([...recent, ...unread, ...active].map((row) => [row.id, row]));
    const ranked = rankChats(
      [...rows.values()].map((row) => {
        const updatedAt = Number(row.updated_at);
        const unseen = updatedAt > Number(row.seen_at);
        return {
          sessionId: row.id,
          // A title or label may end in half an emoji, which the Mac app cannot decode.
          title: row.title.toWellFormed(),
          agentName: row.agent_name.toWellFormed(),
          status: busy.get(row.id)?.activity ?? (unseen ? 'unread' : 'idle'),
          step: null,
          updatedAt,
        };
      }),
    );
    return Promise.all(
      ranked.map(async (chat) => {
        const step = await this.#step(tenantId, chat, busy.get(chat.sessionId));
        return { ...chat, step: step === null ? null : excerpt(step) };
      }),
    );
  }

  /**
   * Each chat with unfinished, unpaused work; one waiting on the user outranks one working.
   * Forgets the steps of messages whose task isn't working.
   */
  async #busy(tenantId: string): Promise<Map<string, Busy>> {
    // Calls that start while this reads are judged by the next pass, which they ask for.
    const known = [...this.#calls.keys()];
    const rows = await this.deps.db.kysely
      .selectFrom('tasks')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('session_id', 'is not', null)
      .where('state', 'not in', FINAL_TASK_STATES)
      // A paused task does nothing until resumed.
      .where('paused_at', 'is', null)
      .execute();
    const tasks = rows.map(taskFromRow);
    const busy = new Map<string, Busy>();
    for (const task of tasks) {
      if (!task.sessionId || busy.get(task.sessionId)?.activity === 'waiting') continue;
      busy.set(task.sessionId, { activity: chatActivityOf(task), task });
    }
    await this.#prune(
      tenantId,
      // A held call is still under way: once decided, its step shows again.
      tasks.filter((task) => task.state === 'running' || chatActivityOf(task) === 'running'),
      known,
    );
    return busy;
  }

  /**
   * A reply's steps end with its task, even one stopped mid-call or reported after it ended, and
   * pause while it waits. A reply is one message per stretch between approvals, each in its task's
   * name; tasks and messages exist before they report anything, so no live call is dropped here.
   */
  async #prune(
    tenantId: string,
    working: readonly StoredTask[],
    known: readonly string[],
  ): Promise<void> {
    if (known.length === 0) return;
    const sessions = working.flatMap((task) => (task.sessionId ? [task.sessionId] : []));
    const live =
      sessions.length === 0
        ? []
        : await this.deps.db.kysely
            .selectFrom('messages')
            .select('id')
            .where('tenant_id', '=', tenantId)
            .where('session_id', 'in', sessions)
            .where(
              'task_id',
              'in',
              working.map((task) => task.id),
            )
            .execute();
    const messages = new Set(live.map((row) => row.id));
    for (const key of known) {
      const call = this.#calls.get(key);
      if (call && !messages.has(call.messageId)) this.#calls.delete(key);
    }
  }

  async #step(tenantId: string, chat: RecentChat, busy: Busy | undefined): Promise<string | null> {
    if (chat.status === 'running') {
      return (
        [...this.#calls.values()].findLast((call) => call.sessionId === chat.sessionId)?.label ??
        null
      );
    }
    const reason = busy?.task.waitingFor;
    if (reason?.kind === 'user') return reason.question;
    if (reason?.kind === 'approval') {
      return (await this.deps.approvals.get(tenantId, reason.approvalId))?.action.label ?? null;
    }
    return null;
  }

  #track(sessionId: string, messageId: string, step: ToolStep): void {
    const key = `${messageId}:${step.id}`;
    if (step.state === 'running') this.#calls.set(key, { sessionId, messageId, label: step.label });
    else this.#calls.delete(key);
  }
}
