import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, symlinkSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { HireAgent, Message, ServerEvent, UpdateSession } from '@tippi/protocol';
import { APICallError, simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { AgentStore } from '../src/agents/agent-store.js';
import { ModelFailure } from '../src/agents/model-failure.js';
import { loadRoles } from '../src/agents/roles.js';
import { Approvals } from '../src/chat/approvals.js';
import { ChatStore, LIST_LIMIT, UNTITLED } from '../src/chat/chat-store.js';
import { CHAT_TASK, ChatService, chatHandlers } from '../src/chat/chat-task.js';
import type { ChatNamer } from '../src/chat/chat-title.js';
import { CLI_RESUMED, cliReply } from '../src/chat/cli-reply.js';
import { IMAGE_LEFT_OUT } from '../src/chat/prompt.js';
import { ReplyMessages } from '../src/chat/reply-messages.js';
import type { CodexInstall } from '../src/cli-agents/codex-install.js';
import { ToolGrants } from '../src/cli-agents/tool-grants.js';
import { systemClock } from '../src/clock.js';
import { transaction } from '../src/db/transaction.js';
import { newId } from '../src/ids.js';
import { Artifacts } from '../src/projects/artifacts.js';
import { ProjectFiles } from '../src/projects/files.js';
import type { ProjectStore } from '../src/projects/project-store.js';
import { readJournal } from '../src/tasks/journal.js';
import type { StageHandlers } from '../src/tasks/runner.js';
import { createStageContext } from '../src/tasks/stage-context.js';
import { StepGate } from '../src/tasks/step-gate.js';
import { toolCatalog } from '../src/tools/catalog.js';
import { defineTool } from '../src/tools/tool.js';
import { offlineCodex } from './codex-harness.js';
import { DATABASE_KINDS, freshDatabase } from './databases.js';
import { createHarness, type Harness } from './harness.js';
import { testProjects } from './projects-harness.js';
import { sandboxDeps } from './sandbox-harness.js';
import { defaultModels, mockModels, TEST_MODEL } from './test-models.js';

const ROLES_DIR = fileURLToPath(new URL('../../../roles', import.meta.url));
const TENANT = 'tenant';
const BROKEN = 'broken-model';
const TEXT_ONLY = 'text-only-model';
const REMOVED_SOURCE = newId();
const CLAUDE_CODE = { sourceId: newId(), modelId: 'haiku' };

/** A model whose provider is down. */
const brokenModel = new MockLanguageModelV4({
  doStream: async () => {
    throw new Error('Provider unavailable');
  },
});

/** Calls of the text-only model still to fail as an outage does. */
const outage = { left: 0 };

/** A model whose provider refuses images, and which says so once told why it can't see one. */
const textOnlyModel = new MockLanguageModelV4({
  doStream: async ({ prompt }) => {
    if (!JSON.stringify(prompt).includes(IMAGE_LEFT_OUT)) {
      throw new APICallError({
        message: 'This model does not support image input',
        url: 'https://models.test',
        requestBodyValues: {},
        statusCode: 400,
      });
    }
    if (outage.left > 0) {
      outage.left--;
      throw new TypeError('fetch failed');
    }
    return {
      stream: simulateReadableStream({
        chunks: [
          { type: 'text-start', id: 't' },
          { type: 'text-delta', id: 't', delta: 'My model takes no images.' },
          { type: 'text-end', id: 't' },
          { type: 'finish', finishReason: { unified: 'stop', raw: undefined }, usage },
        ],
      }),
    };
  },
});

const usage = {
  inputTokens: { total: 1000, noCache: 1000, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 200, text: 200, reasoning: undefined },
};

/** Replies with `text`, or, while `hang` is set, thinks, starts writing, and waits to be aborted. */
function chatModel() {
  const state = {
    text: 'Hello from the agent.',
    hang: false,
    /** What the agent's commands do while it answers. */
    work: async () => {},
  };
  const model = new MockLanguageModelV4({
    doStream: async (options) => {
      await state.work();
      if (state.hang) {
        return {
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue({ type: 'reasoning-start', id: 'r' });
              controller.enqueue({ type: 'reasoning-delta', id: 'r', delta: 'Weighing it' });
              controller.enqueue({ type: 'text-start', id: 't' });
              controller.enqueue({ type: 'text-delta', id: 't', delta: 'Halfway' });
              // Stopped before the call, as a real provider's fetch would notice.
              if (options.abortSignal?.aborted) controller.error(options.abortSignal.reason);
              options.abortSignal?.addEventListener('abort', () =>
                controller.error(options.abortSignal?.reason),
              );
            },
          }),
        };
      }
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-start', id: 't' },
            { type: 'text-delta', id: 't', delta: state.text },
            { type: 'text-end', id: 't' },
            { type: 'finish', finishReason: { unified: 'stop', raw: undefined }, usage },
          ],
        }),
      };
    },
  });
  return { model, state };
}

function isRunning(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}

describe.each(DATABASE_KINDS)('chat (%s)', (kind) => {
  let harness: Harness;
  let agents: AgentStore;
  let projects: ProjectStore;
  let chat: ChatStore;
  let service: ChatService;
  let files: ProjectFiles;
  let mock: ReturnType<typeof chatModel>;
  let events: ServerEvent[];
  let grants: ToolGrants;
  let codex: CodexInstall;
  let sandboxing: ReturnType<typeof sandboxDeps>;
  let namings: Parameters<ChatNamer['name']>[];

  beforeEach(async () => {
    grants = new ToolGrants(() => 'http://127.0.0.1:1');
    codex = offlineCodex();
    sandboxing = sandboxDeps(systemClock);
    mock = chatModel();
    let handlers: StageHandlers | undefined;
    harness = await createHarness(await freshDatabase(kind), (taskKind) =>
      taskKind === CHAT_TASK ? handlers : undefined,
    );
    chat = new ChatStore(harness.db, systemClock, harness.events);
    projects = testProjects(harness.db, { events: harness.events });
    agents = new AgentStore(
      harness.db,
      systemClock,
      chat,
      projects,
      () => loadRoles(ROLES_DIR),
      defaultModels,
    );
    files = new ProjectFiles(tmpdir());
    const deps = {
      db: harness.db,
      clock: systemClock,
      events: harness.events,
      tasks: harness.tasks,
      runner: harness.runner,
      chat,
      agents,
      projects,
      models: mockModels(
        ({ modelId }) =>
          modelId === BROKEN ? brokenModel : modelId === TEXT_ONLY ? textOnlyModel : mock.model,
        [REMOVED_SOURCE],
        [CLAUDE_CODE.sourceId],
      ),
      tools: toolCatalog([]),
      grants,
      codex,
      ...sandboxing,
      files,
      artifacts: new Artifacts(harness.db, systemClock, files),
      approvals: new Approvals(harness.db, systemClock, harness.events, harness.tasks),
      jobs: { get: async () => undefined },
      namer: {
        // Never done: a send that waited for the name would hang.
        name: (...request: Parameters<ChatNamer['name']>) => {
          namings.push(request);
          return new Promise<void>(() => {});
        },
        stop: async () => {},
      },
    };
    namings = [];
    handlers = chatHandlers(deps);
    service = new ChatService(deps);
    events = [];
    harness.events.subscribe(({ event }) => events.push(event));
    harness.start();
  });

  afterEach(async () => {
    await harness.stop();
  });

  const reply = async (id: string, status: Message['status']) => {
    let message: Message | undefined;
    await expect
      .poll(
        async () => {
          message = await chat.getMessage(TENANT, id);
          return message?.status;
        },
        { timeout: 5000 },
      )
      .toBe(status);
    if (!message) throw new Error('reply vanished');
    return message;
  };

  it('hires from a role into a greeting', async () => {
    const { agent, session } = await agents.hire(TENANT, { roleId: 'content-writer' });
    expect(agent.roleId).toBe('content-writer');
    const messages = await chat.listMessages(TENANT, session.id);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.author).toBe('agent');
  });

  it('hires every agent with every tool, whatever its role', async () => {
    const defaults = ['memory', 'web', 'files', 'shell', 'coding'];
    const toolsOf = async (input: HireAgent) =>
      (await agents.hire(TENANT, input)).agent.access.tools;
    expect(await toolsOf({ roleId: 'inbox-manager' })).toEqual(defaults);
    expect(await toolsOf({ name: 'Ada', jobDescription: 'Helps out.' })).toEqual(defaults);
    expect(await toolsOf({ roleId: 'software-engineer' })).toEqual(defaults);
    // A hire that names its access gets exactly that.
    const access = { tools: ['web'], connectors: [] };
    expect(await toolsOf({ roleId: 'inbox-manager', access })).toEqual(['web']);
  });

  it('streams a reply, records usage, and keeps the conversation as context', async () => {
    const { agent, session } = await agents.hire(TENANT, { roleId: 'content-writer' });
    const first = await service.send(TENANT, session.id, {
      content: 'Draft a tagline',
      attachments: [],
    });
    expect((await reply(first.reply.id, 'complete')).content).toBe('Hello from the agent.');
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'message.delta', messageId: first.reply.id }),
    );

    mock.state.text = 'A second reply.';
    const second = await service.send(TENANT, session.id, { content: 'Shorter', attachments: [] });
    await reply(second.reply.id, 'complete');
    const prompt = JSON.stringify(mock.model.doStreamCalls[1]?.prompt);
    expect(prompt).toContain('Draft a tagline');
    expect(prompt).toContain('Hello from the agent.');

    const totals = await agents.usage(TENANT, agent.id);
    expect(totals).toMatchObject({ inputTokens: 2000, outputTokens: 400, tasks: 2 });
    expect(totals.costMicros).toBeGreaterThan(0);
  });

  it('shows what a reply made: artifacts by version, not its working files', async () => {
    const { session } = await agents.hire(TENANT, { roleId: 'content-writer' });
    const files = new ProjectFiles(tmpdir());
    const folder = `sessions/${session.id}`;
    const put = (path: string, text: string) =>
      files.write(session.projectId, `${folder}/${path}`, Buffer.from(text));
    const replyTo = async (content: string) => {
      const sent = await service.send(TENANT, session.id, { content, attachments: [] });
      await reply(sent.reply.id, 'complete');
      return chat.getMessage(TENANT, sent.reply.id);
    };
    mock.state.work = async () => {
      await put('artifacts/plan.md', 'first');
      await put('work/raw.csv', 'a,b');
    };
    const first = await replyTo('Write a plan');
    expect(first?.attachments).toMatchObject([
      { name: 'plan.md', path: `${folder}/artifacts/plan.md`, version: 1 },
    ]);
    expect(first?.parts).toEqual([]);

    // Changed by the user between replies: a version, but not one the next reply made.
    mock.state.work = async () => {};
    await put('artifacts/plan.md', 'mine');
    expect((await replyTo('Thanks'))?.attachments).toEqual([]);
    mock.state.work = async () => void (await put('artifacts/plan.md', 'third'));
    expect((await replyTo('Change it'))?.attachments).toMatchObject([
      { path: `${folder}/artifacts/plan.md`, version: 3 },
    ]);

    // Two at once: one that starts doesn't take what the other has made so far.
    mock.state.hang = true;
    mock.state.work = async () => void (await put('artifacts/first.md', 'first'));
    const { reply: slow } = await service.send(TENANT, session.id, {
      content: 'Go',
      attachments: [],
    });
    const made = (name: string) => files.has(session.projectId, `${folder}/artifacts/${name}`);
    await expect.poll(() => made('first.md'), { timeout: 5000 }).toBe(true);
    const calls = mock.model.doStreamCalls.length;
    mock.state.work = async () => {};
    const { reply: other } = await service.send(TENANT, session.id, {
      content: 'And',
      attachments: [],
    });
    await expect.poll(() => mock.model.doStreamCalls.length, { timeout: 5000 }).toBe(calls + 1);
    await service.stop(TENANT, slow.id);
    await expect
      .poll(async () => (await chat.getMessage(TENANT, slow.id))?.attachments, { timeout: 5000 })
      .toMatchObject([
        { path: `${folder}/artifacts/first.md`, version: 1, versionId: expect.any(String) },
      ]);
    await service.stop(TENANT, other.id);
    // Its last look at the folder comes after the stop, and must not see the next reply's file.
    await harness.runner.ended([slow.taskId, other.taskId].filter((id) => id !== null));

    // Stopped midway: what it had made by then is still its own.
    mock.state.work = async () => void (await put('artifacts/half.md', 'half'));
    const { reply: half } = await service.send(TENANT, session.id, {
      content: 'More',
      attachments: [],
    });
    await expect.poll(() => made('half.md'), { timeout: 5000 }).toBe(true);
    await service.stop(TENANT, half.id);
    await expect
      .poll(async () => (await chat.getMessage(TENANT, half.id))?.attachments, { timeout: 5000 })
      .toMatchObject([{ path: `${folder}/artifacts/half.md`, version: 1 }]);
  });

  it('names a new chat after its first message', async () => {
    const { agent, session: greeting } = await agents.hire(TENANT, { roleId: 'content-writer' });
    const session = await transaction(harness.db, (tx) =>
      chat.createSession(tx, {
        tenantId: TENANT,
        projectId: greeting.projectId,
        agentId: agent.id,
        title: UNTITLED,
      }),
    );
    const sent = await service.send(TENANT, session.id, {
      content: '  Plan the launch\nfor next week',
      attachments: [],
    });
    await reply(sent.reply.id, 'complete');
    await service.send(TENANT, session.id, { content: 'Something else', attachments: [] });
    expect((await chat.getSession(TENANT, session.id))?.title).toBe('Plan the launch');
    expect(events).toContainEqual({
      type: 'session',
      session: expect.objectContaining({ id: session.id, title: 'Plan the launch' }),
    });
    // Its agent is asked for a better name once, for the first message only.
    expect(namings).toEqual([
      [
        TENANT,
        expect.objectContaining({ id: agent.id }),
        session.projectId,
        session.id,
        sent.message.content,
      ],
    ]);
  });

  it('keeps an archived project read-only, and an agent to the projects it is on in', async () => {
    const { agent, session } = await agents.hire(TENANT, { roleId: 'content-writer' });
    const send = () => service.send(TENANT, session.id, { content: 'Hi', attachments: [] });
    await projects.update(TENANT, session.projectId, { agentIds: [] });
    await expect(send()).rejects.toThrow('switched off');
    await projects.update(TENANT, session.projectId, { agentIds: [agent.id] });
    await harness.db.kysely
      .updateTable('projects')
      .set({ archived_at: 1 })
      .where('id', '=', session.projectId)
      .execute();
    await expect(send()).rejects.toThrow('archived');
  });

  it('asks for no name for a chat that already has one, or a message with no words', async () => {
    const { agent, session: greeting } = await agents.hire(TENANT, { roleId: 'content-writer' });
    const create = (title: string) =>
      transaction(harness.db, (tx) =>
        chat.createSession(tx, {
          tenantId: TENANT,
          projectId: greeting.projectId,
          agentId: agent.id,
          title,
        }),
      );
    const titled = await create('Launch plan');
    const empty = await create(UNTITLED);
    const sent = [
      await service.send(TENANT, titled.id, { content: 'Plan the launch', attachments: [] }),
      await service.send(TENANT, empty.id, { content: '  \n ', attachments: [] }),
    ];
    for (const each of sent) await reply(each.reply.id, 'complete');
    expect(namings).toEqual([]);
  });

  it('marks a chat unread when a reply finishes, until the user sees it', async () => {
    const unread = async (id: string) => (await chat.getSession(TENANT, id))?.unread;
    // A new hire's greeting and the user's own message are no news to the user.
    const { session } = await agents.hire(TENANT, { roleId: 'content-writer' });
    expect(await unread(session.id)).toBe(false);
    mock.state.hang = true;
    const stopped = await service.send(TENANT, session.id, { content: 'Hi', attachments: [] });
    expect(await unread(session.id)).toBe(false);
    await expect.poll(() => mock.model.doStreamCalls.length, { timeout: 5000 }).toBe(1);
    await service.stop(TENANT, stopped.reply.id);
    await reply(stopped.reply.id, 'stopped');
    expect(await unread(session.id)).toBe(false);

    mock.state.hang = false;
    const sent = await service.send(TENANT, session.id, { content: 'Again', attachments: [] });
    await reply(sent.reply.id, 'complete');
    expect(await unread(session.id)).toBe(true);

    expect(await chat.markSeen(TENANT, session.id)).toBe(true);
    expect(await unread(session.id)).toBe(false);
    // A release replayed after a crash marks the reply failed, then complete, again: nothing new.
    for (const status of ['failed', 'complete'] as const) {
      await transaction(harness.db, (tx) =>
        chat.updateMessage(tx, TENANT, sent.reply.id, { status }),
      );
    }
    expect(await unread(session.id)).toBe(false);
    expect(events.findLast((event) => event.type === 'session')).toEqual({
      type: 'session',
      session: expect.objectContaining({ id: session.id, unread: false }),
    });
    expect(await chat.markSeen(TENANT, newId())).toBe(false);
  });

  it('marks a chat unread for news in the same millisecond the user last saw it', async () => {
    const frozen = new ChatStore(harness.db, { now: () => 1000 }, harness.events);
    const session = await transaction(harness.db, (tx) =>
      frozen.createSession(tx, { tenantId: TENANT, projectId: 'w', agentId: 'a', title: 'Chat' }),
    );
    await transaction(harness.db, (tx) =>
      frozen.insertMessage(tx, {
        tenantId: TENANT,
        sessionId: session.id,
        author: 'agent',
        agentId: 'a',
        taskId: null,
        replyTo: null,
        content: 'Done.',
        attachments: [],
        status: 'complete',
      }),
    );
    expect((await frozen.getSession(TENANT, session.id))?.unread).toBe(true);
  });

  it('leaves a chat as read or unread as it was when a reply or run starts empty', async () => {
    const frozen = new ChatStore(harness.db, { now: () => 1000 }, harness.events);
    const session = await transaction(harness.db, (tx) =>
      frozen.createSession(tx, { tenantId: TENANT, projectId: 'w', agentId: 'a', title: 'Chat' }),
    );
    const post = (status: 'complete' | 'streaming', quiet: boolean) =>
      transaction(harness.db, (tx) =>
        frozen.insertMessage(tx, {
          tenantId: TENANT,
          sessionId: session.id,
          author: 'agent',
          agentId: 'a',
          taskId: null,
          replyTo: null,
          content: '',
          attachments: [],
          status,
          quiet,
        }),
      );
    const unread = async () => (await frozen.getSession(TENANT, session.id))?.unread;

    await post('streaming', true);
    expect(await unread()).toBe(false);
    // A run's result the user hasn't opened stays unread when the next run starts.
    await post('complete', false);
    await post('streaming', true);
    expect(await unread()).toBe(true);
    await frozen.markSeen(TENANT, session.id);
    await post('streaming', true);
    expect(await unread()).toBe(false);
  });

  it("never changes another tenant's chat", async () => {
    const session = await transaction(harness.db, (tx) =>
      chat.createSession(tx, { tenantId: TENANT, projectId: 'w', agentId: 'a', title: 'Chat' }),
    );
    const before = await chat.getSession(TENANT, session.id);
    await transaction(harness.db, (tx) =>
      chat.insertMessage(tx, {
        tenantId: 'other-tenant',
        sessionId: session.id,
        author: 'agent',
        agentId: 'a',
        taskId: null,
        replyTo: null,
        content: 'Done.',
        attachments: [],
        status: 'complete',
      }),
    );
    expect(await chat.getSession(TENANT, session.id)).toEqual(before);
  });

  it('stops a reply mid-stream, then retries it in place', async () => {
    const { session } = await agents.hire(TENANT, { roleId: 'content-writer' });
    mock.state.hang = true;
    const sent = await service.send(TENANT, session.id, {
      content: 'Write a novel',
      attachments: [],
    });
    await expect
      .poll(async () => (await chat.listMessages(TENANT, session.id)).at(-1)?.content, {
        timeout: 5000,
      })
      .toBe('Halfway');
    await service.stop(TENANT, sent.reply.id);
    // What it showed so far stays, after a reload too.
    await expect
      .poll(async () => (await chat.listMessages(TENANT, session.id)).at(-1), { timeout: 5000 })
      .toMatchObject({
        status: 'stopped',
        content: 'Halfway',
        steps: [expect.objectContaining({ type: 'thought', text: 'Weighing it' })],
      });

    mock.state.hang = false;
    const retried = await service.retry(TENANT, sent.reply.id);
    expect(retried.id).toBe(sent.reply.id);
    expect((await reply(sent.reply.id, 'complete')).content).toBe('Hello from the agent.');
  });

  it('stops all of a chat’s work at once', async () => {
    const { session } = await agents.hire(TENANT, { roleId: 'content-writer' });
    mock.state.hang = true;
    const sent = await service.send(TENANT, session.id, {
      content: 'Write a novel',
      attachments: [],
    });
    await expect.poll(() => mock.model.doStreamCalls.length, { timeout: 5000 }).toBe(1);
    await service.stopChat(TENANT, session.id);
    await reply(sent.reply.id, 'stopped');
    await expect(service.stopChat(TENANT, newId())).rejects.toMatchObject({ code: 'not-found' });
  });

  it('takes messages sent to one chat at the same moment, one after the other', async () => {
    const { agent, session: first } = await agents.hire(TENANT, { roleId: 'content-writer' });
    const session = await transaction(harness.db, (tx) =>
      chat.createSession(tx, {
        tenantId: TENANT,
        projectId: first.projectId,
        agentId: agent.id,
        title: UNTITLED,
      }),
    );
    // As from two windows: each holds the chat while it posts, so neither may block the other.
    const sent = await Promise.all(
      ['Hi', 'Hello'].map((content) =>
        service.send(TENANT, session.id, { content, attachments: [] }),
      ),
    );
    for (const each of sent) await reply(each.reply.id, 'complete');
    const users = (await chat.listMessages(TENANT, session.id)).filter((m) => m.author === 'user');
    expect(users.map((message) => message.content).sort()).toEqual(['Hello', 'Hi']);
  });

  it('adds a message sent again after its answer was lost only once', async () => {
    const { agent, session: hired } = await agents.hire(TENANT, { roleId: 'content-writer' });
    const openChat = () =>
      transaction(harness.db, (tx) =>
        chat.createSession(tx, {
          tenantId: TENANT,
          projectId: hired.projectId,
          agentId: agent.id,
          title: UNTITLED,
        }),
      );
    const session = await openChat();
    const message = { content: 'Hi', attachments: [], sendId: randomUUID() };
    const [first, again] = await Promise.all([
      service.send(TENANT, session.id, message),
      service.send(TENANT, session.id, message),
    ]);
    expect(again.message.id).toBe(first.message.id);
    expect(again.reply.id).toBe(first.reply.id);
    // It was sent, whatever has happened to the chat since.
    await chat.updateSession(TENANT, session.id, { archived: true });
    expect((await service.send(TENANT, session.id, message)).message.id).toBe(first.message.id);
    expect(await chat.listMessages(TENANT, session.id)).toHaveLength(2);

    // The ID is the message's own, not its words, and counts in its own chat alone.
    const other = await openChat();
    const elsewhere = await service.send(TENANT, other.id, message);
    expect(elsewhere.message.sessionId).toBe(other.id);
    await service.send(TENANT, other.id, { ...message, sendId: randomUUID() });
    expect(await chat.listMessages(TENANT, other.id)).toHaveLength(4);
  });

  it('renames and archives a chat, leaving its place and read state as they were', async () => {
    const { agent, session: first } = await agents.hire(TENANT, { roleId: 'content-writer' });
    const session = await transaction(harness.db, (tx) =>
      chat.createSession(tx, {
        tenantId: TENANT,
        projectId: first.projectId,
        agentId: agent.id,
        title: UNTITLED,
      }),
    );
    const renamed = await chat.updateSession(TENANT, session.id, { title: 'Launch plan' });
    expect(renamed).toMatchObject({ title: 'Launch plan', archivedAt: null });
    expect(renamed?.updatedAt).toBe(session.updatedAt);
    // A name the user gave is kept when the first message comes.
    const sent = await service.send(TENANT, session.id, { content: 'Hi', attachments: [] });
    await reply(sent.reply.id, 'complete');
    expect((await chat.getSession(TENANT, session.id))?.title).toBe('Launch plan');

    const before = await chat.getSession(TENANT, session.id);
    const archived = await chat.updateSession(TENANT, session.id, { archived: true });
    expect(archived?.archivedAt).toEqual(expect.any(Number));
    expect(archived).toMatchObject({ updatedAt: before?.updatedAt, unread: before?.unread });
    expect(events).toContainEqual({
      type: 'session',
      session: expect.objectContaining({ id: session.id, archivedAt: archived?.archivedAt }),
    });
    expect((await chat.updateSession(TENANT, session.id, { archived: true }))?.archivedAt).toBe(
      archived?.archivedAt,
    );
    expect((await chat.updateSession(TENANT, session.id, { archived: false }))?.archivedAt).toBe(
      null,
    );
    expect(await chat.updateSession('other-tenant', session.id, { archived: true })).toBe(
      undefined,
    );
    expect((await chat.getSession(TENANT, session.id))?.archivedAt).toBe(null);
  });

  it('pins a chat without it counting as activity, and never an archived one (#17)', async () => {
    const { session } = await agents.hire(TENANT, { roleId: 'content-writer' });
    const change = (what: UpdateSession) => chat.updateSession(TENANT, session.id, what);
    const before = await chat.getSession(TENANT, session.id);
    expect(before?.pinnedAt).toBeNull();

    const pinned = await change({ pinned: true });
    expect(pinned).toEqual({ ...before, pinnedAt: expect.any(Number) });
    expect(events).toContainEqual({ type: 'session', session: pinned });
    // Pinned again, or renamed, it keeps its place.
    await sleep(2);
    expect(await change({ pinned: true })).toEqual(pinned);
    expect((await change({ title: 'Launch plan' }))?.pinnedAt).toBe(pinned?.pinnedAt);
    expect((await change({ pinned: false }))?.pinnedAt).toBeNull();

    await change({ pinned: true });
    expect(await change({ archived: true })).toMatchObject({
      archivedAt: expect.any(Number),
      pinnedAt: null,
    });
    await expect(change({ pinned: true })).rejects.toThrow('Unarchive it to pin it');
    expect(await change({ archived: false })).toMatchObject({ archivedAt: null, pinnedAt: null });
  });

  it('never pins a chat that is being archived (#17)', async () => {
    const { session } = await agents.hire(TENANT, { roleId: 'content-writer' });
    let pinning: Promise<unknown> = Promise.resolve();
    await transaction(harness.db, async (tx) => {
      await chat.lockSession(tx, TENANT, session.id);
      pinning = expect(chat.updateSession(TENANT, session.id, { pinned: true })).rejects.toThrow(
        'Unarchive it to pin it',
      );
      await sleep(20);
      await chat.archiveIn(tx, TENANT, session.id);
    });
    await pinning;
  });

  it('drops the pin of a chat an older engine archived (#17)', async () => {
    const { session } = await agents.hire(TENANT, { roleId: 'content-writer' });
    await harness.db.kysely
      .updateTable('sessions')
      .set({ archived_at: 2, pinned_at: 1 })
      .where('id', '=', session.id)
      .execute();
    expect((await chat.getSession(TENANT, session.id))?.pinnedAt).toBeNull();
    const back = await chat.updateSession(TENANT, session.id, { archived: false });
    expect(back).toMatchObject({ archivedAt: null, pinnedAt: null });
  });

  it('lists archived chats apart, so they never take the place of other chats', async () => {
    await harness.db.kysely.deleteFrom('sessions').execute();
    const row = (index: number, archived: boolean) => ({
      id: newId(),
      tenant_id: TENANT,
      project_id: 'w',
      agent_id: 'a',
      title: `Chat ${index}`,
      created_at: index,
      updated_at: index,
      seen_at: index,
      archived_at: archived ? 1 : null,
    });
    // The newest chats are archived, and there are as many as the list holds.
    await harness.db.kysely
      .insertInto('sessions')
      .values([
        ...Array.from({ length: LIST_LIMIT }, (_, index) => row(index, false)),
        ...Array.from({ length: 2 }, (_, index) => row(LIST_LIMIT + index, true)),
      ])
      .execute();
    const listed = await chat.listSessions(TENANT);
    expect(listed.filter((session) => session.archivedAt === null)).toHaveLength(LIST_LIMIT);
    expect(listed.filter((session) => session.archivedAt !== null)).toHaveLength(2);
    // Newest first in each part, and an agent's chats only when asked for.
    expect(listed.at(0)?.title).toBe(`Chat ${LIST_LIMIT - 1}`);
    expect(listed.at(-2)?.title).toBe(`Chat ${LIST_LIMIT + 1}`);
    expect(await chat.listSessions(TENANT, { agentId: 'another-agent' })).toEqual([]);
  });

  it('lists every unread or pinned chat, however many newer ones there are (TP-337, #17)', async () => {
    await harness.db.kysely.deleteFrom('sessions').execute();
    const row = (
      title: string,
      updatedAt: number,
      seenAt = updatedAt,
      { archived = false, pinned = false } = {},
    ) => ({
      id: newId(),
      tenant_id: TENANT,
      project_id: 'w',
      agent_id: 'a',
      title,
      created_at: 1,
      updated_at: updatedAt,
      seen_at: seenAt,
      archived_at: archived ? 1 : null,
      pinned_at: pinned ? 1 : null,
    });
    await harness.db.kysely
      .insertInto('sessions')
      .values([
        ...Array.from({ length: LIST_LIMIT - 1 }, (_, index) => row('Newer', 100 + index)),
        row('Newest, unread', 1000, 1),
        row('New, pinned', 900, 900, { pinned: true }),
        row('Old, unread', 20, 1),
        row('Old, read', 10),
        row('Old, pinned', 8, 8, { pinned: true }),
        row('Archived, unread', 5, 1, { archived: true }),
      ])
      .execute();
    const titles = (await chat.listSessions(TENANT)).map((session) => session.title);
    // Latest first, pinned or not, as pins take no other chat's place.
    expect(titles.slice(0, 3)).toEqual(['Newest, unread', 'New, pinned', 'Newer']);
    expect(titles.filter((title) => title === 'Newer')).toHaveLength(LIST_LIMIT - 1);
    expect(titles.filter((title) => title !== 'Newer')).toEqual([
      'Newest, unread',
      'New, pinned',
      'Old, unread',
      'Old, pinned',
      'Archived, unread',
    ]);
    expect(await chat.listSessions(TENANT, { projectId: 'another-project' })).toEqual([]);
  });

  it('retries nothing in a chat archived while the retry stops its reply', async () => {
    const { session } = await agents.hire(TENANT, { roleId: 'content-writer' });
    const sent = await service.send(TENANT, session.id, { content: 'Hi', attachments: [] });
    await reply(sent.reply.id, 'complete');
    // Auto-archive's sweep runs between the retry's first look and its transaction.
    const kill = harness.runner.kill.bind(harness.runner);
    vi.spyOn(harness.runner, 'kill').mockImplementationOnce(async (tenantId, taskId) => {
      await chat.updateSession(TENANT, session.id, { archived: true });
      return kill(tenantId, taskId);
    });

    await expect(service.retry(TENANT, sent.reply.id)).rejects.toMatchObject({
      code: 'conflict',
    });
    expect((await chat.listMessages(TENANT, session.id)).at(-1)).toMatchObject({
      id: sent.reply.id,
      status: 'complete',
    });
  });

  it('lets running work finish in an archived chat, but takes no new messages or retries', async () => {
    const { session } = await agents.hire(TENANT, { roleId: 'content-writer' });
    const sent = await service.send(TENANT, session.id, { content: 'Hi', attachments: [] });
    await chat.updateSession(TENANT, session.id, { archived: true });
    await reply(sent.reply.id, 'complete');

    await expect(
      service.send(TENANT, session.id, { content: 'More', attachments: [] }),
    ).rejects.toMatchObject({ code: 'conflict' });
    await expect(service.retry(TENANT, sent.reply.id)).rejects.toMatchObject({
      code: 'conflict',
    });
    expect((await chat.listMessages(TENANT, session.id)).at(-1)).toMatchObject({
      id: sent.reply.id,
      status: 'complete',
    });

    await chat.updateSession(TENANT, session.id, { archived: false });
    const again = await service.send(TENANT, session.id, { content: 'More', attachments: [] });
    await reply(again.reply.id, 'complete');
  });

  it('fails the reply, saying what to fix, when none of its models is set up', async () => {
    const { session } = await agents.hire(TENANT, {
      roleId: 'content-writer',
      models: [{ sourceId: REMOVED_SOURCE, modelId: 'gone' }],
    });
    const sent = await service.send(TENANT, session.id, { content: 'Hi', attachments: [] });
    expect((await reply(sent.reply.id, 'failed')).content).toContain(
      "I don't have a model to think with",
    );
    // The reply is marked failed just before its task fails: wait for the task too.
    await expect
      .poll(async () => sent.reply.taskId && (await harness.tasks.get(TENANT, sent.reply.taskId)))
      .toMatchObject({
        state: 'failed',
        result: { error: expect.stringContaining("I don't have a model") },
      });
  });

  it('moves to the next model in its chain when one fails', async () => {
    const { agent, session } = await agents.hire(TENANT, {
      roleId: 'content-writer',
      models: [{ sourceId: TEST_MODEL.sourceId, modelId: BROKEN }, TEST_MODEL],
    });
    const sent = await service.send(TENANT, session.id, { content: 'Hi', attachments: [] });
    expect((await reply(sent.reply.id, 'complete')).content).toBe('Hello from the agent.');
    expect(await agents.usage(TENANT, agent.id)).toMatchObject({ tasks: 1, inputTokens: 1000 });
  });

  it('asks a model that refuses images again without them, once no backup is left (TP-311)', async () => {
    const send = async (models: { sourceId: string; modelId: string }[]) => {
      const { session } = await agents.hire(TENANT, { roleId: 'content-writer', models });
      const path = `sessions/${session.id}/uploads/scan.png`;
      await files.write(session.projectId, path, Buffer.from('png'));
      const sent = await service.send(TENANT, session.id, {
        content: 'What does it say?',
        attachments: [{ name: 'scan.png', path, mediaType: 'image/png', size: 3 }],
      });
      return (await reply(sent.reply.id, 'complete')).content;
    };
    const textOnly = { sourceId: TEST_MODEL.sourceId, modelId: TEXT_ONLY };
    expect(await send([textOnly, TEST_MODEL])).toBe('Hello from the agent.');
    expect(await send([textOnly])).toBe('My model takes no images.');
    // An outage while asking again is tried later, not reported as the refusal.
    outage.left = 1;
    expect(await send([textOnly])).toBe('My model takes no images.');
    expect(outage.left).toBe(0);
  });

  it('places each step where it came in the text, for a chat opened mid-reply too', async () => {
    const { session } = await agents.hire(TENANT, { roleId: 'content-writer' });
    const sent = await service.send(TENANT, session.id, {
      content: 'Add 2 and 3',
      attachments: [],
    });
    const task = await harness.tasks.get(
      TENANT,
      (await reply(sent.reply.id, 'complete')).taskId ?? '',
    );
    if (!task) throw new Error('no task');
    const writing = await transaction(harness.db, (tx) =>
      chat.insertMessage(tx, {
        tenantId: TENANT,
        sessionId: session.id,
        author: 'agent',
        agentId: task.agentId,
        taskId: task.id,
        replyTo: sent.message.id,
        content: '',
        attachments: [],
        status: 'streaming',
      }),
    );
    const context = createStageContext(
      { db: harness.db, clock: systemClock, tasks: harness.tasks, gate: new StepGate() },
      task,
      'work',
      3,
      [],
      new AbortController().signal,
      { add: () => {} },
    );
    const deps = { db: harness.db, events: harness.events, chat };
    const replies = await ReplyMessages.open(deps, context, sent.message, writing.id);
    const add = {
      type: 'tool' as const,
      id: 'c1',
      tool: 'add',
      kind: 'other' as const,
      label: 'Adding',
    };
    // A turn replayed from the journal shows its text; a later one starts its own paragraph.
    replies.turn(0, 'Let me add.');
    replies.step({ ...add, state: 'running' });
    replies.delta('It is 5.');
    const opened = async () =>
      (await chat.listMessages(TENANT, session.id)).find((message) => message.id === writing.id);
    expect(await opened()).toMatchObject({
      content: 'Let me add.\n\nIt is 5.',
      steps: [{ ...add, at: 11, state: 'running' }],
      seq: expect.any(Number),
    });
    replies.turn(1, 'It is 5.');
    replies.step({ ...add, state: 'done', output: '5' });
    await replies.save({});
    expect(await opened()).toMatchObject({
      content: 'Let me add.\n\nIt is 5.',
      steps: [{ ...add, at: 11, state: 'done', output: '5' }],
    });
    const live = events.flatMap((event) =>
      (event.type === 'message.delta' || event.type === 'message.step') &&
      event.messageId === writing.id
        ? [event.seq]
        : [],
    );
    expect(live).toHaveLength(4);
    expect(live).toEqual(live.toSorted((a, b) => a - b));
  });

  it('shows the steps of replies stored before, above their text', async () => {
    const { session } = await agents.hire(TENANT, { roleId: 'content-writer' });
    const [greeting] = await chat.listMessages(TENANT, session.id);
    if (!greeting) throw new Error('no greeting');
    const old = { type: 'tool', callId: 'c1', tool: 'web', label: 'Searching', state: 'done' };
    await harness.db.kysely
      .updateTable('messages')
      .set({ parts: JSON.stringify([old]) })
      .where('id', '=', greeting.id)
      .execute();
    expect(await chat.getMessage(TENANT, greeting.id)).toMatchObject({
      parts: [],
      steps: [
        {
          type: 'tool',
          id: 'c1',
          at: 0,
          tool: 'web',
          kind: 'other',
          label: 'Searching',
          state: 'done',
        },
      ],
    });
  });

  // These start a stand-in CLI that is a script, which tippi never runs on Windows.
  describe.skipIf(process.platform === 'win32')('with Claude Code', () => {
    let originalPath: string | undefined;
    let sessions: string;

    beforeEach(async () => {
      const bin = await mkdtemp(join(tmpdir(), 'tippi-bin-'));
      await copyFile(new URL('./fixtures/fake-claude.mjs', import.meta.url), join(bin, 'claude'));
      await chmod(join(bin, 'claude'), 0o755);
      sessions = join(bin, 'sessions');
      await mkdir(sessions);
      originalPath = process.env.PATH;
      process.env.PATH = [bin, originalPath].join(delimiter);
    });

    afterEach(() => {
      process.env.PATH = originalPath;
      sandboxing.sandbox.stopAll();
    });

    /** Each prompt Claude Code got: its process and that one's grant token, its session, whether it resumed it, and the text. */
    const calls = async () =>
      (await readFile(join(sessions, 'calls.jsonl'), 'utf8'))
        .trim()
        .split('\n')
        .map((line) =>
          z
            .object({
              pid: z.number(),
              token: z.string(),
              session: z.string(),
              resumed: z.boolean(),
              ownTools: z.boolean(),
              text: z.string(),
            })
            .parse(JSON.parse(line)),
        );

    const converse = async (...contents: string[]) => {
      const { agent, session } = await agents.hire(TENANT, {
        roleId: 'content-writer',
        models: [CLAUDE_CODE],
      });
      const replies: Message[] = [];
      for (const content of contents) {
        const sent = await service.send(TENANT, session.id, { content, attachments: [] });
        replies.push(await reply(sent.reply.id, 'complete'));
      }
      return { agent, session, replies };
    };

    /** Send `content`, and return the prompt Claude Code got for it once the reply is `status`. */
    const sendAndCall = async (
      sessionId: string,
      content: string,
      status: Message['status'] = 'complete',
    ) => {
      const sent = await service.send(TENANT, sessionId, { content, attachments: [] });
      await reply(sent.reply.id, status);
      return (await calls()).at(-1);
    };

    it('shows its thoughts, plan and steps in order with its text, to a chat opened mid-reply too', async () => {
      const { session } = await agents.hire(TENANT, {
        roleId: 'content-writer',
        models: [CLAUDE_CODE],
      });
      const sent = await service.send(TENANT, session.id, {
        content: 'Take a while',
        attachments: [],
      });
      const thought = expect.objectContaining({ type: 'thought', at: 0, text: 'Weighing it' });
      // Opened while Claude Code works: what it did so far, from which live events carry on.
      await expect
        .poll(async () => (await chat.listMessages(TENANT, session.id)).at(-1), { timeout: 5000 })
        .toMatchObject({ status: 'streaming', content: 'Hello from Claude', steps: [thought] });
      const done = await reply(sent.reply.id, 'complete');
      const at = 'Hello from Claude'.length;
      expect(done.content).toMatch(/^Hello from Claude\n\nRead /);
      expect(done.steps).toEqual([
        thought,
        {
          type: 'plan',
          id: 'plan',
          at,
          entries: [{ content: 'Look it up', status: 'in_progress' }],
        },
        expect.objectContaining({ type: 'tool', at, label: 'ls notes', output: 'a.txt\nb.txt' }),
      ]);
    });

    it('carries on in its own session, sent only what is new', async () => {
      await converse('Create the launch ticket', 'Now assign it to me');
      const [first, second] = await calls();
      expect(first).toMatchObject({
        resumed: false,
        text: expect.stringContaining('Create the launch ticket'),
      });
      expect(second).toMatchObject({ session: first?.session, resumed: true });
      expect(second?.text).toContain('Now assign it to me');
      expect(second?.text).not.toContain('Create the launch ticket');
    });

    it('answers the next message in the Claude Code the last reply left open', async () => {
      await converse('Create the launch ticket', 'Now assign it to me', 'Thanks');
      const [first, second, third] = await calls();
      expect([second?.pid, third?.pid]).toEqual([first?.pid, first?.pid]);
    });

    it('starts Claude Code again, in its session, once the one left open was stopped', async () => {
      const { session } = await converse('Create the launch ticket');
      const [first] = await calls();
      await sandboxing.sandbox.stop(session.projectId);
      const next = await sendAndCall(session.id, 'Now assign it to me');
      expect(next).toMatchObject({ session: first?.session, resumed: true });
      expect(next?.pid).not.toBe(first?.pid);
    });

    it('lends nothing to what the one left open started, once the chat has moved project', async () => {
      const { agent, session } = await converse('Create the launch ticket');
      const launch = await projects.create(TENANT, { name: 'Launch', agentIds: [agent.id] });
      await transaction(harness.db, (tx) => chat.moveSession(tx, TENANT, session.id, launch.id));
      const sent = await service.send(TENANT, session.id, {
        content: 'Take a while',
        attachments: [],
      });
      await expect.poll(async () => (await calls()).length, { timeout: 5000 }).toBe(2);
      const [first, second] = await calls();
      expect(second?.pid).not.toBe(first?.pid);
      // While the reply is written: a GET is refused as such (405) only once its token is good.
      const server = createServer((request, response) => {
        void grants.handle(request, response, undefined);
      });
      await once(server.listen(0, '127.0.0.1'), 'listening');
      const { port } = z.object({ port: z.number() }).parse(server.address());
      const statusFor = async (authorization = '') =>
        (await fetch(`http://127.0.0.1:${port}`, { headers: { authorization } })).status;
      const statuses = [await statusFor(first?.token), await statusFor(second?.token)];
      server.closeAllConnections();
      server.close();
      expect(statuses).toEqual([401, 405]);
      await reply(sent.reply.id, 'complete');
    });

    it('waits for what a reply left in the background, and shows how it ended', async () => {
      const { session, replies } = await converse('Watch the build');
      expect(replies[0]?.content).toMatch(/The build passed\.$/);
      const [first] = await calls();
      const next = await sendAndCall(session.id, 'Thanks');
      expect(next).toMatchObject({ session: first?.session, resumed: true });
      expect(next?.pid).not.toBe(first?.pid);
    });

    it('ends one that starts to work by itself between replies', async () => {
      const { session } = await converse('Wake up later');
      const [first] = await calls();
      await expect.poll(() => isRunning(first?.pid ?? 0), { timeout: 5000 }).toBe(false);
      expect((await sendAndCall(session.id, 'Thanks'))?.resumed).toBe(true);
    });

    it('starts over with the whole conversation when it no longer has the session', async () => {
      const { session } = await converse('Create the launch ticket');
      sandboxing.kept.close(session.id);
      const [first] = await calls();
      await rm(join(sessions, first?.session ?? ''));
      const sent = await service.send(TENANT, session.id, {
        content: 'Now assign it to me',
        attachments: [],
      });
      expect((await reply(sent.reply.id, 'complete')).content).toContain('Hello from Claude');
      const [, failed, fresh] = await calls();
      expect(failed).toMatchObject({ session: first?.session, resumed: true });
      expect(fresh?.resumed).toBe(false);
      expect(fresh?.text).toContain('Create the launch ticket');
      expect(fresh?.text).toContain('Now assign it to me');
    });

    it('answers a retried message in a new session, not one that saw the first answer', async () => {
      const { replies } = await converse('Create the launch ticket', 'Now assign it to me');
      const retried = replies[1];
      if (!retried) throw new Error('no reply');
      await service.retry(TENANT, retried.id);
      // The CLI's own record of its third run: the reply's status can't tell it apart from the
      // first attempt's, which may still be closing.
      await expect.poll(async () => (await calls()).length, { timeout: 5000 }).toBe(3);
      const [first, , again] = await calls();
      expect(again?.resumed).toBe(false);
      expect(again?.session).not.toBe(first?.session);
      expect(again?.text).toContain('Create the launch ticket');
    });

    it('starts over after a reply that carried on in the session and then failed', async () => {
      const { session } = await converse('Create the launch ticket');
      const failed = await sendAndCall(session.id, 'Fail halfway', 'failed');
      expect(failed?.resumed).toBe(true);
      const next = await sendAndCall(session.id, 'Now assign it to me');
      expect(next?.resumed).toBe(false);
      expect(next?.text).toContain('Create the launch ticket');
    });

    it('starts over while another reply in the chat is still being written', async () => {
      const { session } = await converse('Create the launch ticket');
      const slow = await service.send(TENANT, session.id, {
        content: 'Take a while',
        attachments: [],
      });
      // Its CLI has started once it records the call: a process start, so the file's usual wait.
      await expect.poll(async () => (await calls()).length, { timeout: 5000 }).toBe(2);
      const next = await sendAndCall(session.id, 'Now assign it to me');
      await reply(slow.reply.id, 'complete');
      expect(next?.resumed).toBe(false);
      expect(next?.text).toContain('Create the launch ticket');
    });

    it('starts over when the agent moved to another model', async () => {
      const { agent, session } = await converse('Create the launch ticket');
      await agents.update(TENANT, agent.id, { models: [{ ...CLAUDE_CODE, modelId: 'sonnet' }] });
      const next = await sendAndCall(session.id, 'Now assign it to me');
      expect(next?.resumed).toBe(false);
      expect(next?.text).toContain('Create the launch ticket');
    });

    it('starts over when the last reply came from an API key', async () => {
      const { agent, session } = await agents.hire(TENANT, { roleId: 'content-writer' });
      const first = await service.send(TENANT, session.id, { content: 'Hi', attachments: [] });
      await reply(first.reply.id, 'complete');
      await agents.update(TENANT, agent.id, { models: [CLAUDE_CODE] });
      const next = await sendAndCall(session.id, 'Now assign it to me');
      expect(next?.resumed).toBe(false);
      expect(next?.text).toContain('Hello from the agent.');
    });

    it('starts over after a crash once the run before it carried on in the session', async () => {
      const { replies } = await converse('Create the launch ticket');
      const [first] = await calls();
      const task = await harness.tasks.get(TENANT, replies[0]?.taskId ?? '');
      if (!task || !first) throw new Error('no reply');
      const contextOf = async () =>
        createStageContext(
          { db: harness.db, clock: systemClock, tasks: harness.tasks, gate: new StepGate() },
          task,
          'work',
          2,
          await readJournal(harness.db, TENANT, task.id),
          new AbortController().signal,
          { add: () => {} },
        );
      // The run before the crash journaled the resume, so the session may hold its catch-up.
      await (await contextOf()).step(CLI_RESUMED, z.string(), async () => first.session);
      await cliReply({
        context: await contextOf(),
        grants,
        codex,
        ...sandboxDeps(systemClock),
        kind: 'claude-code',
        modelId: CLAUDE_CODE.modelId,
        instructions: 'Be brief.',
        messages: [{ role: 'user', content: 'Now assign it to me' }],
        resume: async () => ({
          session: {
            kind: 'claude-code',
            modelId: CLAUDE_CODE.modelId,
            id: first.session,
            instructionsDigest: '',
          },
          messages: [{ role: 'user', content: 'Now assign it to me' }],
        }),
        tools: [],
        onDelta: () => {},
        onStep: () => {},
        release: async () => {
          throw new Error('No tools in this test');
        },
        onUsage: async () => {},
      });
      expect((await calls()).at(-1)?.resumed).toBe(false);
    });

    it('gets its own tools, after a snapshot, only for an agent that may run commands', async () => {
      const { replies } = await converse('Fix the build');
      expect((await calls()).at(-1)?.ownTools).toBe(false);
      const task = await harness.tasks.get(TENANT, replies[0]?.taskId ?? '');
      if (!task?.projectId) throw new Error('no reply');
      const { sandbox, snapshots, kept } = sandboxDeps(systemClock);
      const shell = defineTool({
        name: 'run_command',
        group: 'shell',
        description: 'Runs a command',
        input: z.object({}),
        label: () => 'Running',
        run: async () => ({}),
      });
      const reply = async (attempt: number, signal: AbortSignal, onUsage: () => Promise<void>) =>
        cliReply({
          context: createStageContext(
            { db: harness.db, clock: systemClock, tasks: harness.tasks, gate: new StepGate() },
            task,
            'work',
            attempt,
            await readJournal(harness.db, TENANT, task.id),
            signal,
            { add: () => {} },
          ),
          grants,
          codex,
          sandbox,
          snapshots,
          kept,
          kind: 'claude-code',
          modelId: CLAUDE_CODE.modelId,
          instructions: 'Be brief.',
          messages: [{ role: 'user', content: 'Fix the build' }],
          tools: [shell],
          onDelta: () => {},
          onStep: () => {},
          release: async () => {
            throw new Error('No tools in this test');
          },
          onUsage,
        });
      // Stopped once it had answered: nothing of it is left running.
      const stop = new AbortController();
      const pid = async () => (await calls()).at(-1)?.pid ?? 0;
      const before = await pid();
      await reply(2, stop.signal, async () => stop.abort()).catch(() => undefined);
      expect(await pid()).not.toBe(before);
      expect(kept.take(task.sessionId ?? '')).toBeUndefined();
      await expect.poll(async () => isRunning(await pid()), { timeout: 5000 }).toBe(false);
      // Not left open for the next reply yet: this one's end would take back its tools.
      await reply(3, new AbortController().signal, async () =>
        expect(kept.take(task.sessionId ?? '')).toBeUndefined(),
      );
      expect((await calls()).at(-1)?.ownTools).toBe(true);
      const left = kept.take(task.sessionId ?? '');
      expect(left).toBeDefined();
      left?.agent.close();
      expect((await snapshots.list(task.projectId)).map((each) => each.label)).toEqual([
        'claude-code reply',
      ]);
    });

    it('fails over to the next model, saying why, when its sandbox refuses to run', async () => {
      const { replies } = await converse('Fix the build');
      const task = await harness.tasks.get(TENANT, replies[0]?.taskId ?? '');
      if (!task?.projectId) throw new Error('no reply');
      const { sandbox, snapshots, kept } = sandboxDeps(systemClock);
      const root = sandbox.root(task.projectId);
      mkdirSync(root, { recursive: true });
      symlinkSync(tmpdir(), join(root, '.tippi'));
      const reply = cliReply({
        context: createStageContext(
          { db: harness.db, clock: systemClock, tasks: harness.tasks, gate: new StepGate() },
          task,
          'work',
          3,
          await readJournal(harness.db, TENANT, task.id),
          new AbortController().signal,
          { add: () => {} },
        ),
        grants,
        codex,
        sandbox,
        snapshots,
        kept,
        kind: 'claude-code',
        modelId: CLAUDE_CODE.modelId,
        instructions: 'Be brief.',
        messages: [{ role: 'user', content: 'Fix the build' }],
        tools: [],
        onDelta: () => {},
        onStep: () => {},
        release: async () => {
          throw new Error('No tools in this test');
        },
        onUsage: async () => {},
      });
      await expect(reply).rejects.toBeInstanceOf(ModelFailure);
      await expect(reply).rejects.toThrow('.tippi is a symbolic link');
    });
  });
});
