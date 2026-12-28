import {
  type Agent,
  type Attachment,
  FINAL_TASK_STATES,
  type Message,
  type SendMessage,
} from '@tippi/protocol';
import type { ModelMessage } from 'ai';
import { z } from 'zod';
import type { AgentStore } from '../agents/agent-store.js';
import { type RunAgentDeps, type RunAgentOptions, runAgent } from '../agents/run-agent.js';
import { type Tx, transaction } from '../db/transaction.js';
import type { EngineEvents } from '../events.js';
import { newId } from '../ids.js';
import { log } from '../log.js';
import { modeFor } from '../permissions/modes.js';
import type { ArtifactOwner, Artifacts } from '../projects/artifacts.js';
import type { ProjectFiles } from '../projects/files.js';
import { mediaTypeOf } from '../projects/media-types.js';
import type { ProjectStore } from '../projects/project-store.js';
import type { StageHandlers, TaskRunner } from '../tasks/runner.js';
import {
  ApprovalWait,
  EscalationError,
  recordedStep,
  type StageContext,
} from '../tasks/stage-context.js';
import type { StageOutcome } from '../tasks/stage-machine.js';
import type { StoredTask, TaskStore } from '../tasks/task-store.js';
import { requestOutcomes } from '../team/requests.js';
import { type ChatStore, titleFrom, UNTITLED } from './chat-store.js';
import type { ChatNamer } from './chat-title.js';
import { priorCliSession } from './cli-sessions.js';
import {
  type ConversationDeps,
  conversation,
  instructionsFor,
  modelMessages,
  projectBrief,
} from './prompt.js';
import { ChatInput, ReplyInput, ReplyMessages } from './reply-messages.js';

export const CHAT_TASK = 'chat';

/** How the reply ended: an answer, a question for the user, or a failure it explains. */
const ReplyEnding = z.enum(['answer', 'question', 'failure']);
type ReplyEnding = z.infer<typeof ReplyEnding>;
const REPLY_ENDING = 'reply-ending';
const ARTIFACTS_CHECKED = 'artifacts-checked';
/** The message the reply ended in: after an approval, a later one than the first. */
const REPLY_MESSAGE = 'reply-message';
/** The tool a scheduled run says with that it found nothing new, and the step that records it. */
export const NOTHING_NEW = 'nothing_new';

/** Archived chats take no new work; what was already running finishes. */
export const ARCHIVED = 'This chat is archived';
/** What is sent meanwhile would go to the agent the user is leaving. */
const CHANGING_HANDS =
  'Another agent takes over this chat once the reply under way is done. Wait for it, or cancel the change.';

export class ChatError extends Error {
  constructor(
    message: string,
    readonly code: 'not-found' | 'conflict' | 'changing-hands',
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
  files: ProjectFiles;
  artifacts: Pick<Artifacts, 'check' | 'ofTask'>;
  jobs: ConversationDeps['jobs'];
  namer: Pick<ChatNamer, 'name' | 'stop'>;
  projects: Pick<ProjectStore, 'row' | 'agentOn'>;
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
    let named: Agent | undefined;
    const sent = await transaction(this.deps.db, async (tx) => {
      const session = await chat.lockSession(tx, tenantId, sessionId);
      if (!session) throw new ChatError('Session not found', 'not-found');
      // Before anything that may have changed since: it was sent, whatever holds now.
      const before = input.sendId && (await chat.findSent(tx, tenantId, sessionId, input.sendId));
      if (before) return { ...before, projectId: session.projectId };
      if (session.archivedAt !== null) throw new ChatError(ARCHIVED, 'conflict');
      if (session.pendingAgentId) throw new ChatError(CHANGING_HANDS, 'changing-hands');
      const agent = await agents.get(tenantId, session.agentId, tx);
      if (agent?.status !== 'active') {
        throw new ChatError('This agent is paused or no longer hired', 'conflict');
      }
      await this.#checkProject(tx, tenantId, session.projectId, agent);
      // The first message names the chat: its first line now, the agent's summary soon after.
      if (session.title === UNTITLED && titleFrom(input.content) !== UNTITLED) named = agent;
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
        sendId: input.sendId,
      });
      const reply = await startReply(this.deps, tx, {
        tenantId,
        agent,
        projectId: session.projectId,
        message,
        replyId: newId(),
      });
      return { message, reply, projectId: session.projectId };
    });
    // Alongside the reply, not before it: naming never holds the conversation up.
    if (named) {
      void this.deps.namer.name(tenantId, named, sent.projectId, sessionId, input.content);
    }
    return { message: sent.message, reply: sent.reply };
  }

  /** Stop the work that runs outside tasks, before the engine shuts down. */
  close(): Promise<void> {
    return this.deps.namer.stop();
  }

  /** Stop the task writing this reply (CHAT-2). */
  async stop(tenantId: string, replyId: string): Promise<void> {
    const reply = await this.#reply(tenantId, replyId);
    if (reply.taskId) await this.deps.runner.kill(tenantId, reply.taskId);
  }

  /** Stop all of the chat's unfinished work, as the Mac menu bar's Stop does (APP-1). */
  async stopChat(tenantId: string, sessionId: string): Promise<void> {
    if (!(await this.deps.chat.getSession(tenantId, sessionId))) {
      throw new ChatError('Session not found', 'not-found');
    }
    await transaction(this.deps.db, async (tx) => {
      const session = await this.deps.chat.lockSession(tx, tenantId, sessionId);
      const pending = await this.deps.chat.pendingAssignment(tx, tenantId, sessionId);
      if (!session?.pendingAgentId || !pending) return;
      // An agent about to take over still does, but starts on nothing.
      const { messageId: _, ...change } = pending;
      await this.deps.chat.setPendingAssignment(tx, tenantId, sessionId, change);
    });
    await this.stopTasks(tenantId, sessionId);
  }

  /**
   * Discard the chat's unfinished tasks, even once the chat is gone. Returns all its tasks and
   * those under them, for waiting on any still winding down, as one stopped a moment before.
   */
  async stopTasks(tenantId: string, sessionId: string): Promise<string[]> {
    const ofChat = this.deps.db.kysely
      .selectFrom('tasks')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', sessionId);
    const unfinished = await ofChat.where('state', 'not in', FINAL_TASK_STATES).execute();
    const all = new Set<string>();
    for (const { id } of unfinished) {
      for (const killed of await this.deps.runner.kill(tenantId, id)) all.add(killed);
    }
    for (const { id } of await ofChat.execute()) all.add(id);
    return [...all];
  }

  /** Write this reply again, from a fresh task, by the agent the chat is assigned to now (CHAT-2, CHAT-5). */
  async retry(tenantId: string, replyId: string): Promise<Message> {
    const reply = await this.#reply(tenantId, replyId);
    const session = await this.deps.chat.getSession(tenantId, reply.sessionId);
    if (session?.archivedAt != null) throw new ChatError(ARCHIVED, 'conflict');
    if (session?.pendingAgentId) throw new ChatError(CHANGING_HANDS, 'changing-hands');
    const before = reply.taskId && (await this.deps.tasks.get(tenantId, reply.taskId));
    if (reply.taskId) await this.deps.runner.kill(tenantId, reply.taskId);
    // A reply split at approvals has other parts: the new attempt replaces them all.
    const otherParts = (await this.deps.chat.listMessages(tenantId, reply.sessionId)).filter(
      (each) =>
        reply.taskId !== null &&
        each.taskId === reply.taskId &&
        each.id !== reply.id &&
        each.author === 'agent',
    );
    return transaction(this.deps.db, async (tx) => {
      const parts = [reply, ...otherParts].map((part) => part.id);
      await this.deps.chat.lockMessages(tx, tenantId, { ids: parts });
      for (const part of otherParts) {
        await this.deps.chat.updateMessage(tx, tenantId, part.id, { status: 'stopped' });
      }
      const message =
        reply.replyTo && (await this.deps.chat.getMessage(tenantId, reply.replyTo, tx));
      const session = await this.deps.chat.getSession(tenantId, reply.sessionId, tx);
      // A scheduled run stays with its agent, whoever the chat is assigned to.
      const ofRun = message ? message.parts.some((part) => part.type === 'run') : false;
      const agent =
        session &&
        (await this.deps.agents.get(tenantId, (ofRun && reply.agentId) || session.agentId, tx));
      if (!message || agent?.status !== 'active' || !session) {
        throw new ChatError('This reply can no longer be retried', 'conflict');
      }
      await this.#checkProject(tx, tenantId, session.projectId, agent);
      const restarted = await startReply(this.deps, tx, {
        tenantId,
        agent,
        projectId: session.projectId,
        message,
        replyId: reply.id,
        // The marker says who answers from there on: for another agent, it isn't this one.
        assignedIn:
          before && before.kind === CHAT_TASK && before.agentId === agent.id
            ? ChatInput.parse(before.input).assignedIn
            : undefined,
      });
      // Held last, after its messages as a reply finishing holds them, so a delete can't
      // deadlock with it: a chat deleted meanwhile undoes the retry.
      const held = await this.deps.chat.lockSession(tx, tenantId, reply.sessionId);
      if (!held) throw new ChatError('Session not found', 'not-found');
      // Archived meanwhile, by the user or auto-archive: it takes no new work.
      if (held.archivedAt !== null) throw new ChatError(ARCHIVED, 'conflict');
      // Moved to another project meanwhile: the reply would have started in the old one.
      if (held.projectId !== session.projectId) {
        throw new ChatError('This chat just moved. Retry the reply again.', 'conflict');
      }
      // Assigned meanwhile, or about to be: the reply would have started with the old agent.
      if (held.agentId !== session.agentId || held.pendingAgentId) {
        throw new ChatError(CHANGING_HANDS, 'changing-hands');
      }
      return restarted;
    });
  }

  async #reply(tenantId: string, replyId: string): Promise<Message> {
    const reply = await this.deps.chat.getMessage(tenantId, replyId);
    if (reply?.author !== 'agent') throw new ChatError('Reply not found', 'not-found');
    return reply;
  }

  /**
   * An archived project is read-only, and an agent switched off there can't work in it. The
   * project is held until the reply's task is in, so archiving it finds and stops that task.
   */
  async #checkProject(tx: Tx, tenantId: string, projectId: string, agent: Agent): Promise<void> {
    const project = await this.deps.projects.row(tenantId, projectId, tx, true);
    if (!(await this.deps.projects.agentOn(tenantId, projectId, agent.id, tx))) {
      throw new ChatError(
        `${agent.name} is switched off in ${project.name}. Switch it on there to carry on.`,
        'conflict',
      );
    }
  }
}

/** Create the task, then the reply it fills (new, or reset for a retry). */
export async function startReply(
  deps: Pick<ChatDeps, 'tasks' | 'chat'>,
  tx: Tx,
  {
    tenantId,
    agent,
    projectId,
    message,
    replyId,
    assignedIn,
  }: {
    tenantId: string;
    agent: Agent;
    projectId: string;
    message: Message;
    replyId: string;
    assignedIn?: string;
  },
): Promise<Message> {
  const task = await deps.tasks.create(tx, {
    tenantId,
    kind: CHAT_TASK,
    input: { messageId: message.id, replyId, ...(assignedIn && { assignedIn }) },
    goal: `Reply to: ${message.content.slice(0, 200)}`,
    doneWhen: 'A reply is posted in the chat',
    trigger: { kind: 'user' },
    owner: 'user',
    scope: {
      tools: agent.access.tools,
      connectors: agent.access.connectors,
      mode: await modeFor(tx.db, tenantId, {
        sessionId: message.sessionId,
        agentMode: agent.permissionMode,
      }),
    },
    budget: {},
    agentId: agent.id,
    projectId,
    sessionId: message.sessionId,
  });
  const existing = await deps.chat.getMessage(tenantId, replyId, tx);
  if (existing) {
    const restarted = {
      content: '',
      parts: [],
      steps: [],
      status: 'streaming' as const,
      taskId: task.id,
      agentId: agent.id,
    };
    await deps.chat.updateMessage(tx, tenantId, replyId, restarted);
    return { ...existing, ...restarted };
  }
  return deps.chat.insertMessage(tx, {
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
    // Empty until it ends; ending is what makes the chat unread.
    quiet: true,
  });
}

const advance = (note: string) => async (): Promise<StageOutcome> => ({ kind: 'advance', note });

/** Stage handlers for chat tasks. Work runs the agent; Release marks the reply complete. */
export function chatHandlers(deps: ChatDeps): StageHandlers {
  return {
    frame: advance('Read the message'),
    work: (context) => writeReply(deps, context, (agent) => replyPrompt(deps, context, agent)),
    check: advance('Reply written'),
    release: (context) => releaseReply(deps, context),
  };
}

/** What the agent reads to answer a user message, and how a CLI agent carries on its session. */
async function replyPrompt(
  deps: ChatDeps,
  context: StageContext,
  agent: Agent,
): Promise<ReplyPromptResult | undefined> {
  const { task } = context;
  const { messageId, assignedIn } = ChatInput.parse(task.input);
  const message = await deps.chat.getMessage(task.tenantId, messageId);
  if (!message) return undefined;
  const marker = assignedIn && (await deps.chat.getMessage(task.tenantId, assignedIn));
  return {
    message,
    instructions: instructionsFor(
      agent,
      await projectBrief(deps.db, task.tenantId, task.projectId),
      deps.clock.now(),
      message.sessionId,
    ),
    messages: await conversation(deps, task.tenantId, marker || message, task.agentId),
    cliResume: async () => {
      const prior = await priorCliSession(deps, task, message);
      return (
        prior && {
          session: prior.session,
          messages: await modelMessages(
            deps,
            task.tenantId,
            message.sessionId,
            prior.since,
            task.agentId,
          ),
        }
      );
    },
  };
}

/**
 * Mark the reply complete, then collect teammates' answers (MA-1): the task waits while any is
 * still running, and they are posted as one follow-up. Approvals were settled in Work.
 */
export async function releaseReply(deps: ChatDeps, context: StageContext): Promise<StageOutcome> {
  const { task } = context;
  const input = ReplyInput.parse(task.input);
  const replyId = recordedStep(context.journal, 'work', REPLY_MESSAGE, z.string()) ?? input.replyId;
  const ending = recordedStep(context.journal, 'work', REPLY_ENDING, ReplyEnding) ?? 'answer';
  // Complete for now even if it failed: a failed reply offers Retry, which would discard the
  // teammate requests still to settle below.
  await transaction(deps.db, (tx) =>
    deps.chat.updateMessage(tx, task.tenantId, replyId, { status: 'complete' }),
  );
  const requests = await requestOutcomes(deps, task);
  if ('waitFor' in requests) {
    return {
      kind: 'wait',
      reason: { kind: 'child', taskId: requests.waitFor },
      note: 'Waiting for a teammate',
    };
  }
  if (requests.outcomes.length > 0 && task.sessionId && task.agentId) {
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
            content: requests.outcomes.join('\n\n'),
            attachments: [],
            status: 'complete',
          }),
        ),
    });
  }
  // A failed reply still collects its teammates' answers above; then the task fails, so the user
  // is told something went wrong rather than that the agent finished.
  if (ending === 'failure') {
    await transaction(deps.db, (tx) =>
      deps.chat.updateMessage(tx, task.tenantId, replyId, { status: 'failed' }),
    );
    const reply = await deps.chat.getMessage(task.tenantId, replyId);
    return { kind: 'fail', reason: reply?.content || 'The reply failed.' };
  }
  // A teammate's answer posted above is news, whatever the agent found before it came.
  const nothingNew =
    requests.outcomes.length === 0 &&
    recordedStep(context.journal, 'work', NOTHING_NEW, z.boolean()) === true;
  const result = {
    replyId,
    ...(ending === 'question' && { question: true }),
    ...(nothingNew && { nothingNew }),
  };
  return { kind: 'done', result, note: 'Reply posted' };
}

/** The turn the agent answers, what it reads, and, for a chat reply, how a CLI agent resumes. */
export interface ReplyPromptResult {
  message: Message;
  instructions: string;
  messages: ModelMessage[];
  ownTools?: RunAgentOptions['ownTools'];
  cliResume?: RunAgentOptions['cliResume'];
}

/** The agent's prompt for one reply, or undefined if its source is gone. */
export type ReplyPrompt = (agent: Agent) => Promise<ReplyPromptResult | undefined>;

/** A reply already written isn't lost to a file that can't be read: the next check tries again. */
async function checkArtifacts(deps: ChatDeps, owner: ArtifactOwner): Promise<void> {
  await deps.artifacts
    .check(owner)
    .catch((error: unknown) =>
      log.error('artifacts.check_failed', error, { sessionId: owner.sessionId }),
    );
}

/** Whether another reply in the chat has started and not ended. */
async function othersAtWork(deps: ChatDeps, task: StoredTask, sessionId: string) {
  const other = await deps.db.kysely
    .selectFrom('tasks')
    .select('id')
    .where('tenant_id', '=', task.tenantId)
    .where('session_id', '=', sessionId)
    .where('id', '!=', task.id)
    .where('state', 'in', ['running', 'waiting'])
    .executeTakeFirst();
  return other !== undefined;
}

/** What the task made, shown with its reply: its artifacts (CHAT-3). */
async function results(
  deps: ChatDeps,
  owner: Omit<ArtifactOwner, 'taskId'> | undefined,
  task: StoredTask,
): Promise<Attachment[]> {
  if (!owner) return [];
  await checkArtifacts(deps, { ...owner, taskId: task.id });
  const artifacts = await deps.artifacts.ofTask(task.tenantId, task.id);
  const latest = new Map(artifacts.map((artifact) => [artifact.path, artifact]));
  return [...latest.values()].map((artifact) => ({
    name: artifact.path.split('/').at(-1) ?? artifact.path,
    path: artifact.path,
    mediaType: mediaTypeOf(artifact.path),
    size: artifact.size,
    version: artifact.version,
    versionId: artifact.id,
  }));
}

/** Run the agent and write what it says into the task's reply, streaming as it goes. */
export async function writeReply(
  deps: ChatDeps,
  context: StageContext,
  prompt: ReplyPrompt,
): Promise<StageOutcome> {
  const { task } = context;
  const { replyId } = ReplyInput.parse(task.input);
  const agent = task.agentId ? await deps.agents.get(task.tenantId, task.agentId) : undefined;
  if (!agent) return { kind: 'fail', reason: 'The agent or message no longer exists' };
  // A turn that asked for several approvals carries on once all are decided, not before.
  const undecided = (await deps.approvals.ofTask(task.tenantId, task.id)).find(
    (approval) => approval.status === 'pending',
  );
  if (undecided) throw new ApprovalWait(undecided.id);
  const built = await prompt(agent);
  if (!built) return { kind: 'fail', reason: 'The agent or message no longer exists' };
  const { message, ...options } = built;

  const owner = task.projectId
    ? { tenantId: task.tenantId, projectId: task.projectId, sessionId: message.sessionId }
    : undefined;
  // What the user changed since the last reply is theirs, not this one's. Once per task: after a
  // crash or an approval, the agent's own files are there too.
  if (owner) {
    await context.step(ARTIFACTS_CHECKED, z.boolean(), async () => {
      // With another reply at work in the chat, new files are likely its own: it claims them.
      if (await othersAtWork(deps, task, owner.sessionId)) return false;
      await checkArtifacts(deps, { ...owner, taskId: null });
      return true;
    });
  }
  const replies = await ReplyMessages.open(deps, context, message, replyId);
  let content: string | undefined;
  let ending: ReplyEnding = 'answer';
  let nothingNew = false;
  try {
    const text = await runAgent(deps, context, agent, {
      ...options,
      // What a model that failed said doesn't hold for the one that wrote the reply.
      onModel: () => {
        nothingNew = false;
      },
      onDelta: (delta) => replies.delta(delta),
      onTurn: (number, turnText) => replies.turn(number, turnText),
      onStep: (step) => {
        if (step.type === 'tool' && step.tool === NOTHING_NEW) nothingNew = step.state === 'done';
        replies.step(step);
      },
      onHold: () => replies.hold(),
      onDecided: () => replies.next(),
    });
    replies.finish(text);
  } catch (error) {
    if (error instanceof ApprovalWait) {
      await replies.park();
      throw error;
    }
    // In chat, a question for the user is the reply: their next message answers it.
    if (!(error instanceof EscalationError)) {
      // Stopped or broken mid-run: the reply keeps what it showed and made. Its task says how it
      // ended.
      await replies.save({ attachments: await results(deps, owner, task) });
      throw error;
    }
    content = error.message;
    ending = error.failure ? 'failure' : 'question';
  }
  await replies.save({ content, attachments: await results(deps, owner, task) });
  await replies.stopLeftovers();
  await context.step(REPLY_MESSAGE, z.string(), async () => replies.id);
  await context.step(REPLY_ENDING, ReplyEnding, async () => ending);
  await context.step(NOTHING_NEW, z.boolean(), async () => nothingNew);
  return { kind: 'advance', note: `Wrote a reply using ${replies.toolCalls} tool calls` };
}
