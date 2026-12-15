import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentStore } from '../src/agents/agent-store.js';
import { loadRoles } from '../src/agents/roles.js';
import { ChatStore } from '../src/chat/chat-store.js';
import { CHAT_TASK, ChatService, chatHandlers } from '../src/chat/chat-task.js';
import { ToolGrants } from '../src/cli-agents/tool-grants.js';
import { systemClock } from '../src/clock.js';
import { InboxStore } from '../src/inbox/inbox-store.js';
import type { ResolvedModel } from '../src/models/model-store.js';
import { HANDOFF_SHARE } from '../src/tasks/limits.js';
import { lowerLevel } from '../src/tasks/release-gate.js';
import type { StageHandlers } from '../src/tasks/runner.js';
import {
  onConflictDecided,
  parseDecision,
  REQUEST_TASK,
  requestHandlers,
} from '../src/team/requests.js';
import { teamTools } from '../src/team/tools.js';
import { toolCatalog } from '../src/tools/catalog.js';
import { WorkspaceFiles } from '../src/workspaces/files.js';
import { DATABASE_KINDS, freshDatabase } from './databases.js';
import { createHarness, type Harness } from './harness.js';

const ROLES_DIR = fileURLToPath(new URL('../../../roles', import.meta.url));
const TENANT = 'tenant';

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 5, text: 5, reasoning: undefined },
};
const text = (delta: string) =>
  simulateReadableStream({
    chunks: [
      { type: 'text-start' as const, id: 't' },
      { type: 'text-delta' as const, id: 't', delta },
      { type: 'text-end' as const, id: 't' },
      {
        type: 'finish' as const,
        finishReason: { unified: 'stop' as const, raw: undefined },
        usage,
      },
    ],
  });

/**
 * One model for every agent, steered by the prompt: the asker calls ask_agent, the receiver
 * answers the decision brief with `decision`, then does the work.
 */
function teamModel(state: { receiverId: string; decision: string }) {
  return new MockLanguageModelV4({
    doStream: async ({ prompt }) => {
      const all = JSON.stringify(prompt);
      if (all.includes('Start your reply with one word')) return { stream: text(state.decision) };
      if (all.includes('<request>')) return { stream: text('Try: spring, garden, seeds') };
      if (prompt.some((message) => message.role === 'tool')) return { stream: text('Asked them.') };
      return {
        stream: simulateReadableStream({
          chunks: [
            {
              type: 'tool-call' as const,
              toolCallId: 'call-1',
              toolName: 'ask_agent',
              input: JSON.stringify({
                agentId: state.receiverId,
                question: 'Keywords for spring?',
              }),
            },
            {
              type: 'finish' as const,
              finishReason: { unified: 'tool-calls' as const, raw: undefined },
              usage,
            },
          ],
        }),
      };
    },
  });
}

describe('decisions and authority', () => {
  it('reads the receiver’s decision from its first word', () => {
    expect(parseDecision('DECLINE: not my job')).toEqual({
      decision: 'decline',
      reason: 'not my job',
    });
    expect(parseDecision('negotiate - next week instead').decision).toBe('negotiate');
    expect(parseDecision('Sure, happy to').decision).toBe('accept');
  });

  it('caps delegated authority at the lower of the two ladders', () => {
    expect(lowerLevel('do-quietly', 'draft')).toBe('draft');
    expect(lowerLevel('notice', 'do-then-tell')).toBe('notice');
  });
});

describe.each(DATABASE_KINDS)('team (%s)', (kind) => {
  let harness: Harness;
  let agents: AgentStore;
  let chat: ChatStore;
  let inbox: InboxStore;
  let service: ChatService;
  const state = { receiverId: '', decision: 'ACCEPT' };

  beforeEach(async () => {
    state.decision = 'ACCEPT';
    const model = teamModel(state);
    const handlers = new Map<string, StageHandlers>();
    harness = await createHarness(await freshDatabase(kind), (taskKind) => handlers.get(taskKind));
    chat = new ChatStore(harness.db, systemClock, harness.events);
    const roles = () => loadRoles(ROLES_DIR);
    agents = new AgentStore(harness.db, systemClock, chat, roles);
    inbox = new InboxStore(harness.db, systemClock, harness.events, harness.tasks);
    const deps = {
      db: harness.db,
      clock: systemClock,
      events: harness.events,
      tasks: harness.tasks,
      runner: harness.runner,
      chat,
      agents,
      models: {
        resolve: async (_tenant: string, alias: string): Promise<ResolvedModel> => ({
          alias,
          kind: 'anthropic',
          modelId: 'claude-haiku-5-5',
          model,
        }),
        target: async (_tenant: string, alias: string) => ({
          alias,
          kind: 'anthropic' as const,
          modelId: 'claude-haiku-5-5',
        }),
      },
      tools: toolCatalog(teamTools({ db: harness.db, clock: systemClock, agents, roles })),
      grants: new ToolGrants(() => 'http://127.0.0.1:1'),
      home: tmpdir(),
      files: new WorkspaceFiles(harness.db, systemClock, tmpdir()),
      inbox,
    };
    handlers.set(CHAT_TASK, chatHandlers(deps));
    handlers.set(REQUEST_TASK, requestHandlers(deps));
    inbox.reactions.conflict = onConflictDecided(deps);
    service = new ChatService(deps);
    harness.start();
  });

  afterEach(async () => {
    await harness.stop();
  });

  /** A writer with web and files asks a finance watcher, which also has memory and email. */
  const team = async () => {
    const writer = await agents.hire(TENANT, {
      roleId: 'writer',
      skipShadow: true,
      access: { tools: ['web', 'files'], connectors: [] },
      budget: { tokens: 100_000 },
    });
    const receiver = await agents.hire(TENANT, { roleId: 'finance-watcher', skipShadow: true });
    state.receiverId = receiver.agent.id;
    return { writer, receiver };
  };

  const requestTasks = () =>
    harness.db.kysely.selectFrom('tasks').selectAll().where('kind', '=', REQUEST_TASK).execute();
  const lastMessage = async (sessionId: string) =>
    (await chat.listMessages(TENANT, sessionId)).at(-1)?.content;

  it('asks a teammate and posts the answer, never beyond the asker’s scope or budget', async () => {
    const { writer } = await team();
    await service.send(TENANT, writer.session.id, {
      content: 'Plan the spring post',
      attachments: [],
    });
    await expect
      .poll(() => lastMessage(writer.session.id), { timeout: 5000 })
      .toBe('Finance Watcher: Try: spring, garden, seeds');

    const [request] = await requestTasks();
    if (!request) throw new Error('no request');
    const scope = JSON.parse(request.scope);
    // The receiver's own access is memory and files, plus connectors; the asker has web and files.
    expect(scope).toEqual({ tools: ['files'], connectors: [] });
    expect(JSON.parse(request.budget).tokens).toBeLessThanOrEqual(100_000 * HANDOFF_SHARE);
  });

  it('puts a refusal to the user side by side, and siding with the asker gets it done', async () => {
    state.decision = 'DECLINE: Keywords are not my job';
    const { writer } = await team();
    await service.send(TENANT, writer.session.id, {
      content: 'Plan the spring post',
      attachments: [],
    });
    await expect
      .poll(() => lastMessage(writer.session.id), { timeout: 5000 })
      .toBe('Finance Watcher declined: Keywords are not my job');

    const [conflict] = (await inbox.list(TENANT)).filter((item) => item.kind === 'conflict');
    expect(conflict?.body).toContain('Keywords for spring?');
    expect(conflict?.body).toContain('Keywords are not my job');
    if (!conflict) throw new Error('no conflict');

    await inbox.decide(TENANT, conflict.id, { decision: 'approve' });
    await expect
      .poll(async () => (await requestTasks()).map((task) => task.state).sort(), { timeout: 5000 })
      .toEqual(['done', 'done']);
    const forced = (await requestTasks()).find((task) => JSON.parse(task.input).forced === true);
    expect(JSON.parse(forced?.result ?? 'null')).toEqual({
      decision: 'accepted',
      text: 'Try: spring, garden, seeds',
    });
  });
});
