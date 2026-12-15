import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { Message, ServerEvent } from '@dotkin/protocol';
import { simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentStore } from '../src/agents/agent-store.js';
import { loadRoles } from '../src/agents/roles.js';
import { Approvals } from '../src/chat/approvals.js';
import { ChatStore, UNTITLED } from '../src/chat/chat-store.js';
import { CHAT_TASK, ChatService, chatHandlers } from '../src/chat/chat-task.js';
import { ToolGrants } from '../src/cli-agents/tool-grants.js';
import { systemClock } from '../src/clock.js';
import { transaction } from '../src/db/transaction.js';
import { type ResolvedModel, UnknownAliasError } from '../src/models/model-store.js';
import type { StageHandlers } from '../src/tasks/runner.js';
import { toolCatalog } from '../src/tools/catalog.js';
import { WorkspaceFiles } from '../src/workspaces/files.js';
import { DATABASE_KINDS, freshDatabase } from './databases.js';
import { createHarness, type Harness } from './harness.js';

const ROLES_DIR = fileURLToPath(new URL('../../../roles', import.meta.url));
const TENANT = 'tenant';

const usage = {
  inputTokens: { total: 1000, noCache: 1000, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 200, text: 200, reasoning: undefined },
};

/** Replies with `text`, or, while `hang` is set, streams nothing until aborted. */
function chatModel() {
  const state = { text: 'Hello from the agent.', hang: false };
  const model = new MockLanguageModelV4({
    doStream: async (options) => {
      if (state.hang) {
        return {
          stream: new ReadableStream({
            start(controller) {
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

describe.each(DATABASE_KINDS)('chat (%s)', (kind) => {
  let harness: Harness;
  let agents: AgentStore;
  let chat: ChatStore;
  let service: ChatService;
  let mock: ReturnType<typeof chatModel>;
  let events: ServerEvent[];

  beforeEach(async () => {
    mock = chatModel();
    let handlers: StageHandlers | undefined;
    harness = await createHarness(await freshDatabase(kind), (taskKind) =>
      taskKind === CHAT_TASK ? handlers : undefined,
    );
    chat = new ChatStore(harness.db, systemClock, harness.events);
    agents = new AgentStore(harness.db, systemClock, chat, () => loadRoles(ROLES_DIR));
    const deps = {
      db: harness.db,
      clock: systemClock,
      events: harness.events,
      tasks: harness.tasks,
      runner: harness.runner,
      chat,
      agents,
      models: {
        resolve: async (_tenant: string, alias: string): Promise<ResolvedModel> => {
          if (alias !== 'smart') throw new UnknownAliasError(alias);
          return { alias, kind: 'anthropic', modelId: 'claude-haiku-5-5', model: mock.model };
        },
        target: async (_tenant: string, alias: string) => {
          if (alias !== 'smart') throw new UnknownAliasError(alias);
          return { alias, kind: 'anthropic' as const, modelId: 'claude-haiku-5-5' };
        },
      },
      tools: toolCatalog([]),
      grants: new ToolGrants(() => 'http://127.0.0.1:1'),
      home: tmpdir(),
      files: new WorkspaceFiles(harness.db, systemClock, tmpdir()),
      approvals: new Approvals(harness.db, systemClock, harness.events, harness.tasks),
    };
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
    const { agent, session } = await agents.hire(TENANT, { roleId: 'writer' });
    expect(agent.roleId).toBe('writer');
    const messages = await chat.listMessages(TENANT, session.id);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.author).toBe('agent');
  });

  it('streams a reply, records usage, and keeps the conversation as context', async () => {
    const { agent, session } = await agents.hire(TENANT, { roleId: 'writer' });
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

  it('names a new chat after its first message', async () => {
    const { agent } = await agents.hire(TENANT, { roleId: 'writer' });
    const session = await transaction(harness.db, (tx) =>
      chat.createSession(tx, {
        tenantId: TENANT,
        workspaceId: agent.workspaceId,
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
  });

  it('stops a reply mid-stream, then retries it in place', async () => {
    const { session } = await agents.hire(TENANT, { roleId: 'writer' });
    mock.state.hang = true;
    const sent = await service.send(TENANT, session.id, {
      content: 'Write a novel',
      attachments: [],
    });
    await expect.poll(() => mock.model.doStreamCalls.length, { timeout: 5000 }).toBe(1);
    await service.stop(TENANT, sent.reply.id);
    await reply(sent.reply.id, 'stopped');

    mock.state.hang = false;
    const retried = await service.retry(TENANT, sent.reply.id);
    expect(retried.id).toBe(sent.reply.id);
    expect((await reply(sent.reply.id, 'complete')).content).toBe('Hello from the agent.');
  });

  it('answers with what to fix when its model is not set up', async () => {
    const { session } = await agents.hire(TENANT, { roleId: 'writer', model: 'missing' });
    const sent = await service.send(TENANT, session.id, { content: 'Hi', attachments: [] });
    expect((await reply(sent.reply.id, 'complete')).content).toContain('"missing" isn\'t set up');
  });
});
