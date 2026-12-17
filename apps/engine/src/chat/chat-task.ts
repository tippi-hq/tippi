import { type Agent, type Message, type SendMessage, type ToolActivity } from '@tippi/protocol';
import { z } from 'zod';
import type { AgentStore } from '../agents/agent-store.js';
import { type RunAgentDeps, runAgent } from '../agents/run-agent.js';
import { type Tx, transaction } from '../db/transaction.js';
import type { EngineEvents } from '../events.js';
import { newId } from '../ids.js';
import { releaseApproved } from '../tasks/release-gate.js';
import type { StageHandlers, TaskRunner } from '../tasks/runner.js';
import { EscalationError, recordedStep, type StageContext } from '../tasks/stage-context.js';
import type { StageOutcome } from '../tasks/stage-machine.js';
import type { TaskStore } from '../tasks/task-store.js';
import { requestOutcomes } from '../team/requests.js';
import { toolContextOf } from '../tools/run-tool.js';
import type { WorkspaceFiles } from '../workspaces/files.js';
import { mediaTypeOf } from '../workspaces/media-types.js';
import type { ChatStore } from './chat-store.js';
import { conversation, instructionsFor } from './prompt.js';

export const CHAT_TASK = 'chat';

const ChatInput = z.object({ messageId: z.string(), replyId: z.string() });

/** How the reply ended: an answer, a question for the user, or a failure it explains. */
const ReplyEnding = z.enum(['answer', 'question', 'failure']);
type ReplyEnding = z.infer<typeof ReplyEnding>;
const REPLY_ENDING = 'reply-ending';

export class ChatError extends Error {
  constructor(
    message: string,
    readonly code: 'not-found' | 'conflict',
  ) {
    super(message);
    this.name = 'ChatError';
  }
}

export interface ChatDeps extends RunAgentDeps {
  events: EngineEvents;
  tasks: TaskStore;
  runner: TaskRunner;
  chat: ChatStore;
  agents: AgentStore;
  files: WorkspaceFiles;
}

/** Sending, stopping and retrying chat messages. Each user message is one task (CHAT-1). */
export class ChatService {
  constructor(private readonly deps: ChatDeps) {}

  /** Store the user's message and an empty reply, and start the task that writes the reply. */
  async send(
    tenantId: string,
    sessionId: string,
    input: SendMessage,
  ): Promise<{ message: Message; reply: Message }> {
    const { chat, agents } = this.deps;
    return transaction(this.deps.db, async (tx) => {
      const session = await chat.getSession(tenantId, sessionId, tx);
      if (!session) throw new ChatError('Session not found', 'not-found');
      const agent = await agents.get(tenantId, session.agentId, tx);
      if (agent?.status !== 'active') {
        throw new ChatError('This agent is paused or no longer hired', 'conflict');
      }
      const message = await chat.insertMessage(tx, {
        tenantId,
        sessionId,
        author: 'user',
        agentId: null,
        taskId: null,
        replyTo: null,
        content: input.content,
        attachments: input.attachments,
        status: 'complete',
      });
      const reply = await this.#startReply(tx, tenantId, agent, message, newId());
      return { message, reply };
    });
  }

  /** Stop the task writing this reply (CHAT-2). */
  async stop(tenantId: string, replyId: string): Promise<void> {
    const reply = await this.#reply(tenantId, replyId);
    if (reply.taskId) await this.deps.runner.kill(tenantId, reply.taskId);
  }

  /** Write this reply again, from a fresh task (CHAT-2). */
  async retry(tenantId: string, replyId: string): Promise<Message> {
    const reply = await this.#reply(tenantId, replyId);
    if (reply.taskId) await this.deps.runner.kill(tenantId, reply.taskId);
    return transaction(this.deps.db, async (tx) => {
      const message =
        reply.replyTo && (await this.deps.chat.getMessage(tenantId, reply.replyTo, tx));
      const agent = reply.agentId && (await this.deps.agents.get(tenantId, reply.agentId, tx));
      if (!message || !agent || agent.status !== 'active') {
        throw new ChatError('This reply can no longer be retried', 'conflict');
      }
      return this.#startReply(tx, tenantId, agent, message, reply.id);
    });
  }

  async #reply(tenantId: string, replyId: string): Promise<Message> {
    const reply = await this.deps.chat.getMessage(tenantId, replyId);
    if (reply?.author !== 'agent') throw new ChatError('Reply not found', 'not-found');
    return reply;
  }

  /** Create the task, then the reply it fills (new, or reset for a retry). */
  async #startReply(
    tx: Tx,
    tenantId: string,
    agent: Agent,
    message: Message,
    replyId: string,
  ): Promise<Message> {
    const task = await this.deps.tasks.create(tx, {
      tenantId,
      kind: CHAT_TASK,
      input: { messageId: message.id, replyId },
      goal: `Reply to: ${message.content.slice(0, 200)}`,
      doneWhen: 'A reply is posted in the chat',
      trigger: { kind: 'user' },
      owner: 'user',
      scope: { tools: agent.access.tools, connectors: agent.access.connectors },
      budget: {},
      agentId: agent.id,
      workspaceId: agent.workspaceId,
      sessionId: message.sessionId,
    });
    const existing = await this.deps.chat.getMessage(tenantId, replyId, tx);
    if (existing) {
      await this.deps.chat.updateMessage(tx, tenantId, replyId, {
        content: '',
        parts: [],
        status: 'streaming',
        taskId: task.id,
      });
      return { ...existing, content: '', parts: [], status: 'streaming', taskId: task.id };
    }
    return this.deps.chat.insertMessage(tx, {
      id: replyId,
      tenantId,
      sessionId: message.sessionId,
      author: 'agent',
      agentId: agent.id,
      taskId: task.id,
      replyTo: message.id,
      content: '',
      attachments: [],
      status: 'streaming',
    });
  }
}

const advance = (note: string) => async (): Promise<StageOutcome> => ({ kind: 'advance', note });

/** Stage handlers for chat tasks. Work runs the agent; Release marks the reply complete. */
export function chatHandlers(deps: ChatDeps): StageHandlers {
  return {
    frame: advance('Read the message'),
    work: (context) => writeReply(deps, context),
    check: advance('Reply written'),
    release: (context) => releaseReply(deps, context),
  };
}

/**
 * Post the reply, then carry out what the user approved (SAFE-2) and collect teammates' answers
 * (MA-1). The task waits while either is pending; the outcomes are posted as one follow-up.
 */
async function releaseReply(deps: ChatDeps, context: StageContext): Promise<StageOutcome> {
  const { task } = context;
  const { replyId } = ChatInput.parse(task.input);
  const ending = recordedStep(context.journal, 'work', REPLY_ENDING, ReplyEnding) ?? 'answer';
  // Complete for now even if it failed: a failed reply offers Retry, which would discard the
  // approvals and teammate requests still to settle below.
  await transaction(deps.db, (tx) =>
    deps.chat.updateMessage(tx, task.tenantId, replyId, { status: 'complete' }),
  );
  const tools = await deps.tools(task);
  const approvals = await releaseApproved(deps, context, tools, toolContextOf(context));
  if ('waitFor' in approvals) {
    return {
      kind: 'wait',
      reason: { kind: 'approval', approvalId: approvals.waitFor },
      note: 'Waiting for your approval',
    };
  }
  const requests = await requestOutcomes(deps, task);
  if ('waitFor' in requests) {
    return {
      kind: 'wait',
      reason: { kind: 'child', taskId: requests.waitFor },
      note: 'Waiting for a teammate',
    };
  }
  const outcomes = [...approvals.outcomes, ...requests.outcomes];
  if (outcomes.length > 0 && task.sessionId && task.agentId) {
    const { sessionId, agentId } = task;
    await context.effect({
      key: 'followup',
      kind: 'chat.post',
      intent: { replyTo: replyId },
      schema: z.object({ id: z.string() }),
      perform: () =>
        transaction(deps.db, (tx) =>
          deps.chat.insertMessage(tx, {
            tenantId: task.tenantId,
            sessionId,
            author: 'agent',
            agentId,
            taskId: task.id,
            replyTo: replyId,
            content: outcomes.join('\n\n'),
            attachments: [],
            status: 'complete',
          }),
        ),
    });
  }
  // A failed reply still settles its approvals above; then the task fails, so the user is told
  // something went wrong rather than that the agent finished.
  if (ending === 'failure') {
    await transaction(deps.db, (tx) =>
      deps.chat.updateMessage(tx, task.tenantId, replyId, { status: 'failed' }),
    );
    const reply = await deps.chat.getMessage(task.tenantId, replyId);
    return { kind: 'fail', reason: reply?.content || 'The reply failed.' };
  }
  const result = ending === 'question' ? { replyId, question: true } : { replyId };
  return { kind: 'done', result, note: 'Reply posted' };
}

async function writeReply(deps: ChatDeps, context: StageContext): Promise<StageOutcome> {
  const { task } = context;
  const { messageId, replyId } = ChatInput.parse(task.input);
  const agent = task.agentId ? await deps.agents.get(task.tenantId, task.agentId) : undefined;
  const message = await deps.chat.getMessage(task.tenantId, messageId);
  if (!agent || !message) return { kind: 'fail', reason: 'The agent or message no longer exists' };

  const activities = new Map<string, ToolActivity>();
  const publish = (event: Parameters<EngineEvents['emit']>[0]['event']) =>
    deps.events.emit({ tenantId: task.tenantId, event });
  let content: string;
  let ending: ReplyEnding = 'answer';
  try {
    content = await runAgent(deps, context, agent, {
      instructions: instructionsFor(agent, deps.clock.now()),
      messages: await conversation(deps, task.tenantId, message),
      onDelta: (delta) =>
        publish({ type: 'message.delta', messageId: replyId, sessionId: message.sessionId, delta }),
      onActivity: (activity) => {
        activities.set(activity.callId, activity);
        publish({
          type: 'message.activity',
          messageId: replyId,
          sessionId: message.sessionId,
          activity,
        });
      },
    });
  } catch (error) {
    // In chat, a question for the user is the reply: their next message answers it.
    if (!(error instanceof EscalationError)) throw error;
    content = error.message;
    ending = error.failure ? 'failure' : 'question';
  }
  // Artifacts the task wrote are shown with the reply and preview inline (CHAT-3).
  const artifacts = await deps.files.artifactsOf(task.tenantId, task.id);
  const latest = new Map(artifacts.map((artifact) => [artifact.path, artifact]));
  await transaction(deps.db, (tx) =>
    deps.chat.updateMessage(tx, task.tenantId, replyId, {
      content,
      parts: [...activities.values()],
      attachments: [...latest.values()].map((artifact) => ({
        name: artifact.path.split('/').at(-1) ?? artifact.path,
        path: artifact.path,
        mediaType: mediaTypeOf(artifact.path),
        size: artifact.size,
      })),
    }),
  );
  await context.step(REPLY_ENDING, ReplyEnding, async () => ending);
  return { kind: 'advance', note: `Wrote a reply using ${activities.size} tool calls` };
}
