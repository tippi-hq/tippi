import {
  type Agent,
  type Message,
  type ModelSourceKind,
  type SendMessage,
  SubscriptionSourceKind,
  type ToolActivity,
} from '@dotkin/protocol';
import { z } from 'zod';
import type { AgentStore } from '../agents/agent-store.js';
import type { ToolGrants } from '../cli-agents/tool-grants.js';
import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';
import { type Tx, transaction } from '../db/transaction.js';
import type { EngineEvents } from '../events.js';
import { newId } from '../ids.js';
import type { InboxStore } from '../inbox/inbox-store.js';
import { estimateCost } from '../models/catalog.js';
import { type ModelStore, UnknownAliasError } from '../models/model-store.js';
import { releaseApproved, releaseGate } from '../tasks/release-gate.js';
import type { StageHandlers, TaskRunner } from '../tasks/runner.js';
import { EscalationError, type StageContext } from '../tasks/stage-context.js';
import type { StageOutcome } from '../tasks/stage-machine.js';
import type { TaskStore } from '../tasks/task-store.js';
import { toolContextOf } from '../tools/run-tool.js';
import type { EngineTool } from '../tools/tool.js';
import type { WorkspaceFiles } from '../workspaces/files.js';
import { mediaTypeOf } from '../workspaces/media-types.js';
import type { ChatStore } from './chat-store.js';
import { cliReply } from './cli-reply.js';
import { conversation, instructionsFor } from './prompt.js';

export const CHAT_TASK = 'chat';
const MAX_TURNS = 20;

const ChatInput = z.object({ messageId: z.string(), replyId: z.string() });

export class ChatError extends Error {
  constructor(
    message: string,
    readonly code: 'not-found' | 'conflict',
  ) {
    super(message);
    this.name = 'ChatError';
  }
}

export interface ChatDeps {
  db: Db;
  clock: Clock;
  events: EngineEvents;
  tasks: TaskStore;
  runner: TaskRunner;
  chat: ChatStore;
  agents: AgentStore;
  models: Pick<ModelStore, 'resolve' | 'target'>;
  tools: readonly EngineTool[];
  grants: ToolGrants;
  files: WorkspaceFiles;
  inbox: InboxStore;
  /** Engine home: workspace folders live under it. */
  home: string;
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
      budget: agent.budget,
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
 * Post the reply, then carry out what the user approved (SAFE-2). While any approval is pending
 * the task waits; deciding it wakes the task, and the outcome is posted as a follow-up message.
 */
async function releaseReply(deps: ChatDeps, context: StageContext): Promise<StageOutcome> {
  const { task } = context;
  const { replyId } = ChatInput.parse(task.input);
  await transaction(deps.db, (tx) =>
    deps.chat.updateMessage(tx, task.tenantId, replyId, { status: 'complete' }),
  );
  const tools = deps.tools.filter((tool) => task.scope.tools.includes(tool.group));
  const approvals = await releaseApproved(deps, context, tools, toolContextOf(context));
  if ('waitFor' in approvals) {
    return {
      kind: 'wait',
      reason: { kind: 'approval', approvalId: approvals.waitFor },
      note: 'Waiting for your approval',
    };
  }
  if (approvals.outcomes.length > 0 && task.sessionId && task.agentId) {
    const { sessionId, agentId } = task;
    await context.effect({
      key: 'approvals:report',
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
            content: approvals.outcomes.join('\n'),
            attachments: [],
            status: 'complete',
          }),
        ),
    });
  }
  return { kind: 'done', result: { replyId }, note: 'Reply posted' };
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
  const tools = deps.tools.filter((tool) => task.scope.tools.includes(tool.group));
  const instructions = instructionsFor(agent, deps.clock.now());
  const release = releaseGate(deps, context, agent, () => deps.clock.now());
  const messages = await conversation(deps, task.tenantId, message);
  const onDelta = (delta: string) =>
    publish({ type: 'message.delta', messageId: replyId, sessionId: message.sessionId, delta });
  const onActivity = (activity: ToolActivity) => {
    activities.set(activity.callId, activity);
    publish({
      type: 'message.activity',
      messageId: replyId,
      sessionId: message.sessionId,
      activity,
    });
  };
  const recordUsage = async (
    model: { alias: string; kind: ModelSourceKind; modelId: string },
    usage: { inputTokens: number; outputTokens: number },
  ) => {
    const costMicros = estimateCost(
      model.kind,
      model.modelId,
      usage.inputTokens,
      usage.outputTokens,
    );
    context.addUsage({ ...usage, costMicros });
    await deps.db.kysely
      .insertInto('usage_records')
      .values({
        id: newId(),
        tenant_id: task.tenantId,
        agent_id: agent.id,
        task_id: task.id,
        alias: model.alias,
        model_id: model.modelId,
        input_tokens: usage.inputTokens,
        output_tokens: usage.outputTokens,
        cost_micros: costMicros,
        created_at: deps.clock.now(),
      })
      .execute();
  };
  let content: string;
  try {
    if (await deps.agents.monthlyLimitReached(task.tenantId, agent)) {
      throw new EscalationError(
        `${agent.name} has used this month's budget. Raise it on the agent's page to keep going.`,
      );
    }
    const target = await askIfMissing(agent.model, (alias) =>
      deps.models.target(task.tenantId, alias),
    );
    if (SubscriptionSourceKind.safeParse(target.kind).success) {
      content = await cliReply({
        context,
        grants: deps.grants,
        home: deps.home,
        kind: SubscriptionSourceKind.parse(target.kind),
        modelId: target.modelId,
        instructions,
        messages,
        tools,
        onDelta,
        onActivity,
        release,
        onUsage: (usage) => recordUsage(target, usage),
      });
    } else {
      // Loaded on first use: the AI SDK is the heaviest import, and boot must stay under 1 s.
      const { runAgentLoop } = await import('../agents/agent-loop.js');
      const result = await runAgentLoop({
        context,
        models: async () => ({
          primary: await askIfMissing(agent.model, (alias) =>
            deps.models.resolve(task.tenantId, alias),
          ),
          fallback: agent.fallbackModel
            ? await deps.models.resolve(task.tenantId, agent.fallbackModel).catch(() => undefined)
            : undefined,
        }),
        instructions,
        messages,
        tools,
        maxTurns: MAX_TURNS,
        onDelta,
        onActivity,
        release,
        onUsage: recordUsage,
      });
      content = result.text;
    }
  } catch (error) {
    // In chat, a question for the user is the reply: their next message answers it.
    if (!(error instanceof EscalationError)) throw error;
    content = error.message;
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
  return { kind: 'advance', note: `Wrote a reply using ${activities.size} tool calls` };
}

/** A missing model is a question for the user, not a failure. */
async function askIfMissing<T>(alias: string, lookup: (alias: string) => Promise<T>): Promise<T> {
  try {
    return await lookup(alias);
  } catch (error) {
    if (error instanceof UnknownAliasError) {
      throw new EscalationError(
        `I don't have a model to think with yet: "${alias}" isn't set up. Add one in Settings → Models.`,
      );
    }
    throw error;
  }
}
