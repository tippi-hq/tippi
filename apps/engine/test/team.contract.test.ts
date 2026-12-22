import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentStore } from '../src/agents/agent-store.js';
import { loadRoles } from '../src/agents/roles.js';
import { Approvals } from '../src/chat/approvals.js';
import { ChatStore } from '../src/chat/chat-store.js';
import { CHAT_TASK, ChatService, chatHandlers } from '../src/chat/chat-task.js';
import { CodexInstall } from '../src/cli-agents/codex-install.js';
import { ToolGrants } from '../src/cli-agents/tool-grants.js';
import { systemClock } from '../src/clock.js';
import { Artifacts } from '../src/projects/artifacts.js';
import { ProjectFiles } from '../src/projects/files.js';
import type { ProjectStore } from '../src/projects/project-store.js';
import type { StageHandlers } from '../src/tasks/runner.js';
import { parseDecision, REQUEST_TASK, requestHandlers } from '../src/team/requests.js';
import { teamTools } from '../src/team/tools.js';
import { toolCatalog } from '../src/tools/catalog.js';
import { DATABASE_KINDS, freshDatabase } from './databases.js';
import { createHarness, type Harness } from './harness.js';
import { testProjects } from './projects-harness.js';
import { sandboxDeps } from './sandbox-harness.js';
import { defaultModels, mockModels } from './test-models.js';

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
      // Tool results from earlier messages in the chat don't count: they're history.
      const thisMessage = prompt.slice(prompt.findLastIndex((message) => message.role === 'user'));
      if (thisMessage.some((message) => message.role === 'tool')) {
        return { stream: text('Asked them.') };
      }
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

describe('decisions', () => {
  it('reads the receiver’s decision from its first word', () => {
    expect(parseDecision('DECLINE: not my job')).toEqual({
      decision: 'decline',
      reason: 'not my job',
    });
    expect(parseDecision('negotiate - next week instead').decision).toBe('negotiate');
    expect(parseDecision('Sure, happy to').decision).toBe('accept');
  });
});

describe.each(DATABASE_KINDS)('team (%s)', (kind) => {
  let harness: Harness;
  let agents: AgentStore;
  let projects: ProjectStore;
  let chat: ChatStore;
  let service: ChatService;
  const state = { receiverId: '', decision: 'ACCEPT' };

  beforeEach(async () => {
    state.decision = 'ACCEPT';
    const model = teamModel(state);
    const handlers = new Map<string, StageHandlers>();
    harness = await createHarness(await freshDatabase(kind), (taskKind) => handlers.get(taskKind));
    chat = new ChatStore(harness.db, systemClock, harness.events);
    const roles = () => loadRoles(ROLES_DIR);
    projects = testProjects(harness.db, { clock: systemClock, events: harness.events });
    agents = new AgentStore(harness.db, systemClock, chat, projects, roles, defaultModels);
    const deps = {
      db: harness.db,
      clock: systemClock,
      events: harness.events,
      tasks: harness.tasks,
      runner: harness.runner,
      chat,
      agents,
      projects,
      models: mockModels(() => model),
      tools: toolCatalog(
        teamTools({ db: harness.db, clock: systemClock, agents, projects, roles }),
      ),
      grants: new ToolGrants(() => 'http://127.0.0.1:1'),
      codex: new CodexInstall(join(tmpdir(), 'tippi-codex')),
      ...sandboxDeps(systemClock),
      namer: { name: async () => {}, stop: async () => {} },
      files: new ProjectFiles(tmpdir()),
      artifacts: new Artifacts(harness.db, systemClock, new ProjectFiles(tmpdir())),
      jobs: { get: async () => undefined },
      approvals: new Approvals(harness.db, systemClock, harness.events, harness.tasks),
    };
    handlers.set(CHAT_TASK, chatHandlers(deps));
    handlers.set(REQUEST_TASK, requestHandlers(deps));
    service = new ChatService(deps);
    harness.start();
  });

  afterEach(async () => {
    await harness.stop();
  });

  /** A writer with web and files asks a finance watcher, which also has memory and email. */
  const team = async () => {
    const writer = await agents.hire(TENANT, {
      roleId: 'content-writer',
      access: { tools: ['web', 'files'], connectors: [] },
    });
    const receiver = await agents.hire(TENANT, { roleId: 'bookkeeper' });
    state.receiverId = receiver.agent.id;
    return { writer, receiver };
  };

  const requestTasks = () =>
    harness.db.kysely.selectFrom('tasks').selectAll().where('kind', '=', REQUEST_TASK).execute();
  const lastMessage = async (sessionId: string) =>
    (await chat.listMessages(TENANT, sessionId)).at(-1)?.content;

  it('asks a teammate and posts the answer, never beyond the asker’s scope', async () => {
    const { writer } = await team();
    await service.send(TENANT, writer.session.id, {
      content: 'Plan the spring post',
      attachments: [],
    });
    await expect
      .poll(() => lastMessage(writer.session.id), { timeout: 5000 })
      .toBe('Penny: Try: spring, garden, seeds');

    const [request] = await requestTasks();
    if (!request) throw new Error('no request');
    const scope = JSON.parse(request.scope);
    // The receiver's own access is memory and files, plus connectors; the asker has web and files.
    expect(scope).toEqual({ tools: ['files'], connectors: [], mode: 'manual' });
  });

  it('brings a refusal, or a question only the user can answer, back to the chat', async () => {
    const { writer } = await team();
    const ask = async () => {
      await service.send(TENANT, writer.session.id, {
        content: 'Plan the spring post',
        attachments: [],
      });
    };
    state.decision = 'DECLINE: Keywords are not my job';
    await ask();
    await expect
      .poll(() => lastMessage(writer.session.id), { timeout: 5000 })
      .toBe('Penny declined: Keywords are not my job');

    state.decision = 'ESCALATE: Which budget should the post assume?';
    await ask();
    await expect
      .poll(() => lastMessage(writer.session.id), { timeout: 5000 })
      .toBe('Penny needs you to decide: Which budget should the post assume?');
    expect((await requestTasks()).map((task) => task.state)).toEqual(['done', 'done']);
  });

  it('teams up only with agents switched on in the same project', async () => {
    const { writer, receiver } = await team();
    const projectId = writer.session.projectId;
    const tools = new Map(
      teamTools({
        db: harness.db,
        clock: systemClock,
        agents,
        projects,
        roles: () => loadRoles(ROLES_DIR),
      }).map((tool) => [tool.name, tool]),
    );
    const context = {
      tenantId: TENANT,
      agentId: writer.agent.id,
      taskId: 'task',
      projectId,
      sessionId: writer.session.id,
      callId: 'call-1',
      signal: new AbortController().signal,
      spawn: async () => {
        throw new Error('nothing should be sent');
      },
    };
    const listTeam = tools.get('list_team');
    const ask = tools.get('ask_agent');
    if (!listTeam || !ask) throw new Error('team tools missing');
    expect(await listTeam.run({}, context)).toEqual([
      expect.objectContaining({ id: receiver.agent.id }),
    ]);

    await projects.update(TENANT, projectId, { agentIds: [writer.agent.id] });
    expect(await listTeam.run({}, context)).toEqual([]);
    expect(
      await ask.run({ agentId: receiver.agent.id, question: 'Which keywords?' }, context),
    ).toMatchObject({ sent: false });
  });
});
