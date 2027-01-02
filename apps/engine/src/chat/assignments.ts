import { FINAL_TASK_STATES, type Session, WaitReason } from '@tippi/protocol';
import type { Kysely } from 'kysely';
import { z } from 'zod';
import type { AgentStore } from '../agents/agent-store.js';
import type { Db } from '../db/database.js';
import { parseJson } from '../db/json.js';
import type { Database } from '../db/schema.js';
import { type Tx, transaction } from '../db/transaction.js';
import { newId } from '../ids.js';
import { ProjectError } from '../projects/project-error.js';
import type { ProjectStore } from '../projects/project-store.js';
import { type Job, type NewJob, RetryableError } from '../queue/job.js';
import type { Queue } from '../queue/queue.js';
import type { TaskRunner } from '../tasks/runner.js';
import type { StoredTask, TaskStore } from '../tasks/task-store.js';
import { ChatError } from './chat-error.js';
import type { ChatStore, PendingAssignment } from './chat-store.js';
import { ARCHIVED, startReply } from './chat-task.js';

const WORK = 'assign-chat';
const Payload = z.object({
  work: z.literal(WORK),
  sessionId: z.string(),
  /** A task the agent that left was stuck on, to stop now that the change is made. */
  stuck: z.string().optional(),
});

export interface AssignmentDeps {
  db: Db;
  queue: Pick<Queue, 'enqueue'>;
  tasks: TaskStore;
  chat: ChatStore;
  agents: Pick<AgentStore, 'get'>;
  projects: Pick<ProjectStore, 'row' | 'agentOn'>;
  runner: Pick<TaskRunner, 'kill'>;
}

/**
 * Assigning a chat to another agent in the middle of a conversation (CHAT-5). The change waits in
 * the chat's row until no reply is under way there. The end of each reply queues a look at it, in
 * the same transaction, so a change is neither lost to a restart nor missed when it lands just as
 * the reply ends.
 */
export class ChatAssignments {
  constructor(private readonly deps: AssignmentDeps) {}

  static owns(job: Job): boolean {
    return Payload.safeParse(job.payload).success;
  }

  /** The user picked an agent in the chat. Picking the one it has calls off a waiting change. */
  async assign(tenantId: string, sessionId: string, agentId: string): Promise<Session> {
    const { chat } = this.deps;
    return transaction(this.deps.db, async (tx) => {
      const session = await chat.lockSession(tx, tenantId, sessionId);
      if (!session) throw new ChatError('Session not found', 'not-found');
      if (session.archivedAt !== null) throw new ChatError(ARCHIVED, 'conflict');
      const picked = newId();
      if (agentId === session.agentId) {
        // Kept, so a message sent before this can't ask for the change again.
        await chat.setPendingAssignment(tx, tenantId, sessionId, { agentId, picked });
      } else {
        if (!(await this.#available(tx, tenantId, session.projectId, agentId))) {
          throw new ChatError('This agent is paused or switched off in this project', 'conflict');
        }
        const pending = await chat.pendingAssignment(tx, tenantId, sessionId);
        // A message that already asked for a change is still the one to start on.
        const messageId = session.pendingAgentId ? pending?.messageId : undefined;
        await this.#request(tx, tenantId, session, { agentId, messageId, picked });
      }
      return (await chat.getSession(tenantId, sessionId, tx)) ?? session;
    });
  }

  /**
   * The user's message, which `task` answers, asked for `agentId`, who starts on that message once
   * this reply is complete. Asking for the agent the chat has drops what an earlier message asked.
   * Returns the agent that will have the chat: the one the user picked in the chat or named in a
   * later message meanwhile, if they did, and none if it can't.
   */
  async assignByMessage(
    task: StoredTask,
    messageId: string,
    agentId: string,
  ): Promise<string | undefined> {
    const { tenantId, sessionId } = task;
    if (!sessionId) return undefined;
    return transaction(this.deps.db, async (tx) => {
      const session = await this.deps.chat.lockSession(tx, tenantId, sessionId);
      if (!session) return undefined;
      const pending = await this.deps.chat.pendingAssignment(tx, tenantId, sessionId);
      const { picked = '', messageId: lastAsked = '' } = pending ?? {};
      const settled = pending && (messageId < picked || messageId < lastAsked);
      if (agentId === session.agentId) {
        // Kept, so a reply to an earlier message, still at work, can't ask for the change after all.
        if (!settled) {
          await this.deps.chat.setPendingAssignment(tx, tenantId, sessionId, {
            agentId,
            messageId,
          });
        }
        return agentId;
      }
      const next = settled ? pending.agentId : agentId;
      if (next === session.agentId) return next;
      if (!(await this.#available(tx, tenantId, session.projectId, next))) return undefined;
      await this.#request(tx, tenantId, session, {
        agentId: next,
        messageId: messageId > lastAsked ? messageId : lastAsked,
        picked: settled ? pending.picked : undefined,
      });
      return next;
    });
  }

  /** A task ended or stopped: a change in its chat may have been waiting for it. */
  async replyStopped(tx: Tx, task: StoredTask): Promise<void> {
    if (!task.sessionId) return;
    // Queued whether or not a change waits: one being made right now isn't visible here yet. Not
    // done here either: decisions hold the chat before its tasks, and this holds the task.
    await this.deps.queue.enqueue(tx, takeOver(task.tenantId, task.sessionId));
  }

  /** The queued look: the waiting agent takes over unless a reply is still under way. */
  async run({ tenantId, payload }: Job): Promise<void> {
    const { sessionId, stuck: left } = Payload.parse(payload);
    const { db, chat, queue, runner } = this.deps;
    try {
      if (left) await runner.kill(tenantId, left);
      if (!(await chat.getSession(tenantId, sessionId))?.pendingAgentId) return;
      await transaction(db, async (tx) => {
        const session = await chat.lockSession(tx, tenantId, sessionId);
        const pending = await chat.pendingAssignment(tx, tenantId, sessionId);
        if (!session?.pendingAgentId || !pending) return;
        const { underWay, stuck } = await this.#replies(tx.db, tenantId, sessionId);
        if (underWay.length > 0) return;
        if (!(await this.#handOver(tx, tenantId, session, pending))) return;
        // Stopped by jobs of their own, so a crash can't leave them open for good, and only after
        // the change: a reply stopped before it is one the user stopped.
        for (const taskId of stuck) await queue.enqueue(tx, takeOver(tenantId, sessionId, taskId));
      });
    } catch (error) {
      // The chat takes no messages until this is done: worth trying again.
      throw new RetryableError('Could not hand over the chat', undefined, { cause: error });
    }
  }

  /** With the chat held: change hands now, or wait for the reply under way. */
  async #request(
    tx: Tx,
    tenantId: string,
    session: Session,
    pending: PendingAssignment,
  ): Promise<void> {
    await this.deps.chat.setPendingAssignment(tx, tenantId, session.id, pending);
    const { underWay, stuck } = await this.#replies(tx.db, tenantId, session.id);
    if (underWay.length + stuck.length === 0) {
      await this.#handOver(tx, tenantId, session, pending);
      return;
    }
    // A reply that stopped on an error before this: nothing else would look again.
    await this.deps.queue.enqueue(tx, takeOver(tenantId, session.id));
  }

  /** Returns whether the chat changed hands. */
  async #handOver(
    tx: Tx,
    tenantId: string,
    session: Session,
    { agentId: to, messageId, picked }: PendingAssignment,
  ): Promise<boolean> {
    const { chat, agents } = this.deps;
    const from = session.agentId;
    // Paused, let go or switched off while the change waited: the chat stays, and says so.
    const taken = await this.#available(tx, tenantId, session.projectId, to);
    await chat.setAgent(tx, tenantId, session.id, taken ? to : from);
    const marker = await chat.insertMessage(tx, {
      tenantId,
      sessionId: session.id,
      author: 'agent',
      agentId: taken ? to : from,
      taskId: null,
      replyTo: null,
      content: '',
      attachments: [],
      status: 'complete',
      parts: [{ type: 'chat-assigned', from, to, picked: picked !== undefined, taken }],
      quiet: taken,
    });
    if (!taken || !messageId || session.archivedAt !== null) return taken;
    if (await this.#stopped(tx, tenantId, messageId)) return taken;
    const message = await chat.getMessage(tenantId, messageId, tx);
    const agent = await agents.get(tenantId, to, tx);
    if (!message || !agent || !(await this.#projectOpen(tx, tenantId, session.projectId))) {
      return taken;
    }
    await startReply(this.deps, tx, {
      tenantId,
      agent,
      projectId: session.projectId,
      message,
      replyId: newId(),
      assignedIn: marker.id,
    });
    return taken;
  }

  async #available(tx: Tx, tenantId: string, projectId: string, agentId: string) {
    const agent = await this.deps.agents.get(tenantId, agentId, tx);
    return (
      agent?.status === 'active' &&
      (await this.deps.projects.agentOn(tenantId, projectId, agentId, tx))
    );
  }

  /** Held until the reply's task is in, so archiving the project finds and stops that task. */
  async #projectOpen(tx: Tx, tenantId: string, projectId: string): Promise<boolean> {
    try {
      await this.deps.projects.row(tenantId, projectId, tx, true);
      return true;
    } catch (error) {
      if (error instanceof ProjectError && error.code === 'conflict') return false;
      throw error;
    }
  }

  /** Whether the user stopped the reply to this message: then the request stops with it. */
  async #stopped(tx: Tx, tenantId: string, messageId: string): Promise<boolean> {
    const reply = await tx.db
      .selectFrom('messages')
      .innerJoin('tasks', 'tasks.id', 'messages.task_id')
      .select('tasks.state')
      .where('messages.tenant_id', '=', tenantId)
      .where('messages.reply_to', '=', messageId)
      .orderBy('tasks.id', 'desc')
      .executeTakeFirst();
    return reply?.state === 'discarded';
  }

  /**
   * The chat's replies and scheduled runs that haven't ended: those under way, and those stuck on an
   * error, their own or that of every teammate they still wait for, which won't complete unless the
   * user steps in.
   */
  async #replies(db: Kysely<Database>, tenantId: string, sessionId: string) {
    const rows = await db
      .selectFrom('tasks')
      .select(['id', 'parent_id', 'waiting_for'])
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', sessionId)
      .where('state', 'not in', FINAL_TASK_STATES)
      .execute();
    const isStuck = ({ id, waiting_for }: (typeof rows)[number]): boolean => {
      if (waiting_for === null) return false;
      const wait = parseJson(WaitReason, waiting_for, 'tasks.waiting_for');
      if (wait.kind !== 'child') return wait.kind === 'user';
      const children = rows.filter((row) => row.parent_id === id);
      return children.length > 0 && children.every(isStuck);
    };
    const replies = Map.groupBy(
      rows.filter((row) => row.parent_id === null),
      (row) => (isStuck(row) ? 'stuck' : 'underWay'),
    );
    const ids = (kind: 'stuck' | 'underWay') => (replies.get(kind) ?? []).map((row) => row.id);
    return { underWay: ids('underWay'), stuck: ids('stuck') };
  }
}

function takeOver(tenantId: string, sessionId: string, stuck?: string): NewJob {
  return {
    tenantId,
    lane: 'system',
    kind: 'wake',
    // Tried for hours, not the lane's few seconds: nothing else would open the chat again.
    maxAttempts: 100,
    payload: { work: WORK, sessionId, ...(stuck && { stuck }) },
  };
}
