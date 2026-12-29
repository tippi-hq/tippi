import { chmod, copyFile, mkdtemp } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type Approval,
  chatActivityOf,
  DEFAULT_NOTIFICATION_SETTINGS,
  type DesktopNotice,
  type Message,
  type ServerEvent,
  type Session,
  type Task,
} from '@tippi/protocol';
import { APICallError, simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { AgentStore } from '../src/agents/agent-store.js';
import { loadRoles } from '../src/agents/roles.js';
import { Approvals, approvalDecided } from '../src/chat/approvals.js';
import { ChatStore } from '../src/chat/chat-store.js';
import { CHAT_TASK, ChatService, chatHandlers, NOTHING_NEW } from '../src/chat/chat-task.js';
import { ReplyMessages } from '../src/chat/reply-messages.js';
import { ToolGrants } from '../src/cli-agents/tool-grants.js';
import { systemClock } from '../src/clock.js';
import { transaction } from '../src/db/transaction.js';
import { newId } from '../src/ids.js';
import { Notifier } from '../src/notifications/notifier.js';
import { listAnswers } from '../src/permissions/chat-permissions.js';
import { setPermissionSettings } from '../src/permissions/modes.js';
import { listProjectAllows } from '../src/permissions/project-permissions.js';
import { permissionTools } from '../src/permissions/tools.js';
import { Artifacts } from '../src/projects/artifacts.js';
import { ProjectFiles } from '../src/projects/files.js';
import type { ProjectStore } from '../src/projects/project-store.js';
import { readJournal } from '../src/tasks/journal.js';
import { actionKey, releaseGate } from '../src/tasks/release-gate.js';
import type { StageHandlers } from '../src/tasks/runner.js';
import { ApprovalWait, createStageContext, EscalationError } from '../src/tasks/stage-context.js';
import { StepGate } from '../src/tasks/step-gate.js';
import { toTaskDto } from '../src/tasks/task-store.js';
import { toolCatalog } from '../src/tools/catalog.js';
import { ToolOutput, toolContextOf } from '../src/tools/run-tool.js';
import { commandAnswers } from '../src/tools/shell.js';
import { defineTool } from '../src/tools/tool.js';
import { offlineCodex } from './codex-harness.js';
import { DATABASE_KINDS, freshDatabase } from './databases.js';
import { createHarness, type Harness } from './harness.js';
import { testProjects } from './projects-harness.js';
import { sandboxDeps } from './sandbox-harness.js';
import { defaultModels, mockModels, TEST_MODEL } from './test-models.js';

const ROLES_DIR = fileURLToPath(new URL('../../../roles', import.meta.url));
const TENANT = 'tenant';
/** A task kind that only waits, for driving a CLI agent's held call by hand. */
const HELD = 'held-call';
const CLAUDE_CODE = { sourceId: newId(), modelId: 'haiku' };

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 5, text: 5, reasoning: undefined },
};

const toolCall = (toolName: string, input: string, text = '') => ({
  stream: simulateReadableStream({
    chunks: [
      ...(text
        ? [
            { type: 'text-start' as const, id: 't' },
            { type: 'text-delta' as const, id: 't', delta: text },
            { type: 'text-end' as const, id: 't' },
          ]
        : []),
      { type: 'tool-call' as const, toolCallId: `call-${toolName}`, toolName, input },
      {
        type: 'finish' as const,
        finishReason: { unified: 'tool-calls' as const, raw: undefined },
        usage,
      },
    ],
  }),
});

const answer = (text: string) => ({
  stream: simulateReadableStream({
    chunks: [
      { type: 'text-start' as const, id: 't' },
      { type: 'text-delta' as const, id: 't', delta: text },
      { type: 'text-end' as const, id: 't' },
      {
        type: 'finish' as const,
        finishReason: { unified: 'stop' as const, raw: undefined },
        usage,
      },
    ],
  }),
});

type Prompt = Parameters<MockLanguageModelV4['doStream']>[0]['prompt'];

/** What the last tool call returned, as the model saw it; empty before any call. */
const lastToolOutput = (prompt: Prompt): string => {
  const results = prompt.filter((message) => message.role === 'tool').at(-1);
  return results
    ? JSON.stringify(results.content.map((part) => ('output' in part ? part.output : part)))
    : '';
};

/**
 * Says it will send a note and calls `send_note`, then answers with what the tool returned. With
 * `keyRevoked`, the provider rejects the key instead of answering.
 */
function noteModel({ keyRevoked = false } = {}) {
  return new MockLanguageModelV4({
    doStream: async ({ prompt }) => {
      const output = lastToolOutput(prompt);
      if (output && keyRevoked) {
        throw new APICallError({
          message: 'Invalid API key',
          url: 'https://provider.test',
          requestBodyValues: {},
          statusCode: 401,
        });
      }
      if (output) return answer(`Saw ${output}`);
      return toolCall('send_note', '{"to":"sam","text":"hello"}', 'Sending it.');
    },
  });
}

/** Looks the team up, creates a ticket in it, then names the ticket: two approvals in a row. */
const ticketModel = () =>
  new MockLanguageModelV4({
    doStream: async ({ prompt }) => {
      const output = lastToolOutput(prompt);
      if (output.includes('team-7')) return toolCall('create_ticket', '{"teamId":"team-7"}');
      const created = output.match(/TP-\d+/)?.[0];
      if (created) return answer(`Created ${created}.`);
      return toolCall('find_team', '{"name":"tippi"}');
    },
  });

/** Never stops calling tools, so the agent runs out of turns and asks the user how to go on. */
const restlessModel = () =>
  new MockLanguageModelV4({ doStream: async () => toolCall('no_such_tool', '{}') });

describe.each(DATABASE_KINDS)('approvals in chat (%s)', (kind) => {
  let harness: Harness;
  let agents: AgentStore;
  let chat: ChatStore;
  let approvals: Approvals;
  let projects: ProjectStore;
  let events: ServerEvent[];
  let service: ChatService;
  let sent: { to: string; text: string }[];
  let ran: string[];
  let commands: string[];
  let ordered: string[];
  /** The site place_order's tab is on, as the browser would see it. */
  let shopSite: string;
  let sendNote: ReturnType<typeof defineTool>;
  let placeOrder: ReturnType<typeof defineTool>;
  let model: MockLanguageModelV4;
  /** Serves the tools lent to Claude Code, as the engine's HTTP server does. */
  let grantServer: Server;
  let grants: ToolGrants;

  beforeAll(async () => {
    grantServer = createServer((request, response) => {
      let raw = '';
      request.on('data', (chunk: Buffer) => {
        raw += chunk.toString('utf8');
      });
      request.on('end', () => {
        void grants.handle(request, response, raw ? JSON.parse(raw) : undefined);
      });
    });
    await new Promise<void>((resolve) => grantServer.listen(0, '127.0.0.1', resolve));
  });

  afterAll(() => {
    grantServer.close();
  });

  beforeEach(async () => {
    sent = [];
    ran = [];
    commands = [];
    ordered = [];
    shopSite = 'shop.example';
    model = noteModel();
    sendNote = defineTool({
      name: 'send_note',
      group: 'web',
      description: 'Send a note to someone',
      input: z.object({ to: z.string(), text: z.string() }),
      label: ({ to }) => `Send a note to ${to}`,
      external: { actionType: 'note.send' },
      run: async (input) => {
        sent.push(input);
        return { sent: true };
      },
    });
    const external = (name: string, input: z.ZodObject, value: unknown) =>
      defineTool({
        name,
        group: 'web',
        description: name,
        input,
        label: () => name,
        external: { actionType: `ticket.${name}` },
        run: async () => {
          ran.push(name);
          return value;
        },
      });
    // Work in the sandbox: it asks only when the agent flags it, and answers cover command names.
    const runCommand = defineTool({
      name: 'run_command',
      group: 'web',
      description: 'Run a command',
      input: z.object({ command: z.string() }),
      label: ({ command }) => `Running ${command}`,
      askFirst: commandAnswers,
      run: async ({ command }) => {
        commands.push(command);
        return { exitCode: 0 };
      },
    });
    // Like the browser's buttons: asks in Manual when the agent says it can't be undone, and its
    // Always covers the site in the whole project. Each call is journaled, pinned to its tab.
    placeOrder = defineTool({
      name: 'place_order',
      group: 'web',
      description: 'Place an order on shop.example',
      input: z.object({
        item: z.string(),
        irreversible: z.boolean().optional(),
        tab: z.string().optional(),
      }),
      label: ({ item }) => `Order ${item}`,
      actsOutside: true,
      askFirst: {
        pin: async (input) => ({ ...input, tab: input.tab ?? 'tab-1' }),
        covers: () => [],
        coversIn: async () => [
          { key: `browser:${shopSite}`, label: `Irreversible actions on ${shopSite}` },
        ],
        inManual: (input) => input.irreversible === true,
        always: 'project',
      },
      run: async ({ item }) => {
        ordered.push(item);
        return { ordered: true };
      },
    });
    // Like browser_hand_over: always waits for the user, who does a step only they can do.
    const handOver = defineTool({
      name: 'hand_over',
      group: 'web',
      description: 'Hand the tab to the user',
      input: z.object({}),
      label: () => 'Waiting for you: sign in',
      askFirst: {
        once: true,
        covers: () => [],
        describe: async () => 'Sign in to shop.example',
        handover: async () => ({ reason: 'sign-in', site: 'shop.example', tabId: 'tab-1' }),
      },
      run: async () => {
        ordered.push('signed in');
        return { done: true };
      },
    });
    // As a scheduled run's own tool.
    const nothingNew = defineTool({
      name: NOTHING_NEW,
      group: 'web',
      description: 'Nothing new',
      input: z.object({}),
      label: () => 'Found nothing new',
      run: async () => ({ ok: true }),
    });
    const ticketTools = [
      external('find_team', z.object({ name: z.string() }), { teamId: 'team-7' }),
      external('create_ticket', z.object({ teamId: z.string() }), { id: 'TP-301' }),
    ];
    let handlers: StageHandlers | undefined;
    const wait = async (): Promise<never> => {
      throw new EscalationError('Waiting on the test');
    };
    const waits = { frame: wait, work: wait, check: wait, release: wait };
    harness = await createHarness(
      await freshDatabase(kind),
      (taskKind) => (taskKind === CHAT_TASK ? handlers : taskKind === HELD ? waits : undefined),
      { approval: approvalDecided(approvals) },
    );
    chat = new ChatStore(harness.db, systemClock, harness.events);
    projects = testProjects(harness.db, { clock: systemClock, events: harness.events });
    agents = new AgentStore(
      harness.db,
      systemClock,
      chat,
      projects,
      () => loadRoles(ROLES_DIR),
      defaultModels,
    );
    approvals = new Approvals(harness.db, systemClock, harness.events, harness.tasks);
    const address = grantServer.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    grants = new ToolGrants(() => `http://127.0.0.1:${port}`);
    const deps = {
      db: harness.db,
      clock: systemClock,
      events: harness.events,
      tasks: harness.tasks,
      runner: harness.runner,
      chat,
      agents,
      projects,
      models: mockModels(() => model, [], [CLAUDE_CODE.sourceId]),
      tools: toolCatalog([
        sendNote,
        runCommand,
        placeOrder,
        handOver,
        nothingNew,
        ...ticketTools,
        ...permissionTools(harness.db),
      ]),
      grants,
      codex: offlineCodex(),
      ...sandboxDeps(systemClock),
      namer: { name: async () => {}, stop: async () => {} },
      files: new ProjectFiles(tmpdir()),
      artifacts: new Artifacts(harness.db, systemClock, new ProjectFiles(tmpdir())),
      approvals,
      jobs: { get: async () => undefined },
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

  const ask = async (content = 'Tell Sam hello', projectId?: string) => {
    const { session } = await agents.hire(TENANT, { roleId: 'content-writer', projectId });
    const { reply } = await service.send(TENANT, session.id, { content, attachments: [] });
    return { session, reply };
  };

  /** The agent's last message in the chat: after an approval, a new one below the card. */
  const lastReply = async (session: Session): Promise<Message> => {
    const last = (await chat.listMessages(TENANT, session.id)).at(-1);
    if (last?.author !== 'agent') throw new Error('no reply');
    return last;
  };

  const settled = async (reply: Message, state: string) =>
    expect
      .poll(async () => reply.taskId && (await harness.tasks.get(TENANT, reply.taskId))?.state, {
        timeout: 5000,
      })
      .toBe(state);

  const pending = async (session: Session): Promise<Approval> => {
    const approval = (await approvals.ofSession(TENANT, session.id)).find(
      (each) => each.status === 'pending',
    );
    if (!approval) throw new Error('no pending approval');
    return approval;
  };

  it('asks in the chat before acting, acts once, and carries on with the result', async () => {
    const { session, reply } = await ask();
    await settled(reply, 'waiting');
    expect(sent).toEqual([]);
    const approval = await pending(session);
    expect(approval.action).toMatchObject({
      label: 'Send a note to sam',
      actionType: 'note.send',
      input: { to: 'sam', text: 'hello' },
    });
    expect(events).toContainEqual({ type: 'approval', approval });
    // The reply so far stays above the card, complete, without the call it waits on.
    expect(await chat.getMessage(TENANT, reply.id)).toMatchObject({
      status: 'complete',
      content: 'Sending it.',
      parts: [],
    });

    await approvals.decide(TENANT, approval.id, { decision: 'approve' });
    await settled(reply, 'done');
    expect(sent).toEqual([{ to: 'sam', text: 'hello' }]);
    expect((await approvals.get(TENANT, approval.id))?.status).toBe('done');
    const continued = await lastReply(session);
    expect(continued.id).not.toBe(reply.id);
    expect(continued).toMatchObject({ status: 'complete', replyTo: reply.replyTo });
    expect(continued.createdAt).toBeGreaterThanOrEqual(approval.createdAt);
    expect(continued.content).toContain('"sent":true');
    const task = reply.taskId ? await harness.tasks.get(TENANT, reply.taskId) : undefined;
    expect(task?.result).toEqual({ replyId: continued.id });
  });

  it('marks the chat unread when the reply carried on after an approval ends, not as it starts', async () => {
    let finish = () => {};
    const finishing = new Promise<void>((resolve) => {
      finish = resolve;
    });
    model = new MockLanguageModelV4({
      doStream: async ({ prompt }) => {
        const output = lastToolOutput(prompt);
        if (!output) return toolCall('send_note', '{"to":"sam","text":"hello"}', 'Sending it.');
        await finishing;
        return answer(`Saw ${output}`);
      },
    });
    const { session, reply } = await ask();
    await settled(reply, 'waiting');
    await chat.markSeen(TENANT, session.id);
    await approvals.decide(TENANT, (await pending(session)).id, { decision: 'approve' });
    await expect
      .poll(async () => {
        const last = await lastReply(session);
        return last.id !== reply.id && last.status;
      })
      .toBe('streaming');
    expect((await chat.getSession(TENANT, session.id))?.unread).toBe(false);

    finish();
    await settled(reply, 'done');
    expect((await chat.getSession(TENANT, session.id))?.unread).toBe(true);
  });

  it('still knows that it found nothing new once it carries on after an approval', async () => {
    const calls = [
      () => toolCall(NOTHING_NEW, '{}', ''),
      () => toolCall('send_note', '{"to":"sam","text":"hello"}', 'Sending it.'),
    ];
    model = new MockLanguageModelV4({
      doStream: async ({ prompt }) =>
        calls[prompt.filter(({ role }) => role === 'tool').length]?.() ?? answer('Nothing new.'),
    });
    const { session, reply } = await ask();
    await settled(reply, 'waiting');
    await approvals.decide(TENANT, (await pending(session)).id, { decision: 'approve' });
    await settled(reply, 'done');
    const task = await harness.tasks.get(TENANT, reply.taskId ?? '');
    expect(task?.result).toMatchObject({ nothingNew: true });
  });

  it('retries a reply split at an approval as one new attempt, stopping its other parts', async () => {
    const { session, reply } = await ask();
    await settled(reply, 'waiting');
    await approvals.decide(TENANT, (await pending(session)).id, { decision: 'approve' });
    await settled(reply, 'done');
    const continued = await lastReply(session);

    const retried = await service.retry(TENANT, continued.id);
    expect(retried.taskId).not.toBe(reply.taskId);
    expect(await chat.getMessage(TENANT, reply.id)).toMatchObject({
      status: 'stopped',
      content: 'Sending it.',
    });
  });

  it('finishes a chain of approved steps, using each result in the next', async () => {
    model = ticketModel();
    const { session, reply } = await ask('Create a ticket in the tippi project');
    await settled(reply, 'waiting');
    const lookup = await pending(session);
    expect(lookup.action.tool).toBe('find_team');
    await approvals.decide(TENANT, lookup.id, { decision: 'approve' });

    await expect
      .poll(() => pending(session).then((next) => next.action))
      .toMatchObject({
        tool: 'create_ticket',
        input: { teamId: 'team-7' },
      });
    await approvals.decide(TENANT, (await pending(session)).id, { decision: 'approve' });
    await settled(reply, 'done');
    expect(ran).toEqual(['find_team', 'create_ticket']);
    expect((await lastReply(session)).content).toBe('Created TP-301.');
  });

  /** Send `content` in the chat, and return the conversation the model then saw. */
  const followUp = async (session: Session, content: string): Promise<Prompt> => {
    let seen: Prompt = [];
    model = new MockLanguageModelV4({
      doStream: async ({ prompt }) => {
        seen = prompt.filter((message) => message.role !== 'system');
        return answer('On it.');
      },
    });
    const next = await service.send(TENANT, session.id, { content, attachments: [] });
    await settled(next.reply, 'done');
    return seen;
  };

  it('remembers in a later message what its tools returned in earlier ones', async () => {
    model = ticketModel();
    const { session, reply } = await ask('Create a ticket in the tippi project');
    for (const tool of ['find_team', 'create_ticket']) {
      await expect
        .poll(() => pending(session).then((next) => next.action.tool), { timeout: 5000 })
        .toBe(tool);
      await approvals.decide(TENANT, (await pending(session)).id, { decision: 'approve' });
    }
    await settled(reply, 'done');

    const seen = await followUp(session, 'Now assign it to me');
    // The earlier reply comes from its journal, written in three messages but shown once.
    expect(seen.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'assistant',
      'tool',
      'assistant',
      'user',
    ]);
    expect(lastToolOutput(seen.slice(0, 5))).toContain('TP-301');
    expect(seen.at(-2)).toMatchObject({ content: [{ type: 'text', text: 'Created TP-301.' }] });
  });

  it("leaves a retried reply's first attempt out of later messages", async () => {
    const { session, reply } = await ask();
    await settled(reply, 'waiting');
    await approvals.decide(TENANT, (await pending(session)).id, { decision: 'approve' });
    await settled(reply, 'done');
    // Allowed in this chat already, so the retry doesn't ask again.
    const retried = await service.retry(TENANT, (await lastReply(session)).id);
    await settled(retried, 'done');

    const seen = await followUp(session, 'Thanks');
    expect(seen.filter((message) => message.role === 'tool')).toHaveLength(1);
  });

  it('remembers a reply that ended in a question after its tool calls', async () => {
    model = restlessModel();
    const { session, reply } = await ask();
    await settled(reply, 'done');
    const seen = await followUp(session, 'Continue');
    expect(seen.at(-3)?.role).toBe('tool');
    expect(seen.at(-2)?.role).toBe('assistant');
    expect(JSON.stringify(seen.at(-2))).toContain('Continue, or change the request?');
  });

  it('carries on once every approval a turn asked for is decided, one answer settling all it covers', async () => {
    const calls = [
      { id: 'sam', tool: 'send_note', input: { to: 'sam', text: 'hello' } },
      { id: 'ticket', tool: 'create_ticket', input: { teamId: 'team-7' } },
      { id: 'kim', tool: 'send_note', input: { to: 'kim', text: 'hello' } },
    ];
    model = new MockLanguageModelV4({
      doStream: async ({ prompt }) => {
        const output = lastToolOutput(prompt);
        if (output) return answer(`Saw ${output}`);
        return {
          stream: simulateReadableStream({
            chunks: calls.map((call) => ({
              type: 'tool-call' as const,
              toolCallId: `call-${call.id}`,
              toolName: call.tool,
              input: JSON.stringify(call.input),
            })),
          }),
        };
      },
    });
    const { session, reply } = await ask('Tell Sam and Kim hello, and file a ticket');
    await settled(reply, 'waiting');
    const [sam, ticket, kim] = await approvals.ofSession(TENANT, session.id);
    if (!sam || !ticket || !kim) throw new Error('expected three approvals');
    // Allowing send_note in the chat answers Kim's note too; the ticket still waits.
    await approvals.decide(TENANT, sam.id, { decision: 'approve' });
    expect((await approvals.get(TENANT, kim.id))?.status).toBe('approved');
    await expect
      .poll(async () => reply.taskId && (await harness.tasks.get(TENANT, reply.taskId))?.waitingFor)
      .toEqual({ kind: 'approval', approvalId: ticket.id });
    expect(sent).toEqual([]);

    await approvals.decide(TENANT, ticket.id, { decision: 'decline' });
    await settled(reply, 'done');
    expect(sent).toEqual([
      { to: 'sam', text: 'hello' },
      { to: 'kim', text: 'hello' },
    ]);
    expect(ran).toEqual([]);
    const replies = (await chat.listMessages(TENANT, session.id)).filter(
      (message) => message.taskId === reply.taskId,
    );
    expect(replies.map((message) => message.id)).toEqual([reply.id, (await lastReply(session)).id]);
    expect((await lastReply(session)).content).toMatch(/"sent":true.*the user declined it/);
  });

  it('never acts on a declined action, and says so', async () => {
    const { session, reply } = await ask();
    await settled(reply, 'waiting');
    const approval = await pending(session);
    await approvals.decide(TENANT, approval.id, { decision: 'decline' });
    await settled(reply, 'done');
    expect(sent).toEqual([]);
    const continued = await lastReply(session);
    expect(continued.id).not.toBe(reply.id);
    expect(continued.content).toContain('the user declined it');
    await expect(approvals.decide(TENANT, approval.id, { decision: 'approve' })).rejects.toThrow(
      'Already decided',
    );
  });

  describe('permission modes', () => {
    /** Calls `tool` once for each new user message, then answers with what it returned. */
    const calls = (tool: string, input: Record<string, unknown>) =>
      new MockLanguageModelV4({
        doStream: async ({ prompt }) =>
          prompt.at(-1)?.role === 'user'
            ? toolCall(tool, JSON.stringify(input))
            : answer(`Saw ${lastToolOutput(prompt)}`),
      });

    const say = async (session: Session, content: string) =>
      (await service.send(TENANT, session.id, { content, attachments: [] })).reply;

    const modeOf = async (reply: Message) =>
      reply.taskId && (await harness.tasks.get(TENANT, reply.taskId))?.scope.mode;

    it("takes the chat's mode, else its agent's, else the app's, from the next message", async () => {
      model = new MockLanguageModelV4({ doStream: async () => answer('Hi.') });
      const { session, reply } = await ask('Hi');
      expect(await modeOf(reply)).toBe('manual');
      await setPermissionSettings(harness.db, systemClock, TENANT, { mode: 'auto' });
      expect(await modeOf(await say(session, 'Hi'))).toBe('auto');
      await agents.update(TENANT, session.agentId, { permissionMode: 'manual' });
      expect(await modeOf(await say(session, 'Hi'))).toBe('manual');
      await chat.setPermissionMode(TENANT, session.id, 'auto');
      expect(await modeOf(await say(session, 'Hi'))).toBe('auto');
      expect((await chat.getSession(TENANT, session.id))?.permissionMode).toBe('auto');
    });

    it('in Auto, acts without asking unless the agent flags the call', async () => {
      await setPermissionSettings(harness.db, systemClock, TENANT, { mode: 'auto' });
      model = calls('send_note', { to: 'sam', text: 'hello' });
      const { session, reply } = await ask();
      await settled(reply, 'done');
      expect(sent).toEqual([{ to: 'sam', text: 'hello' }]);
      expect(await approvals.ofSession(TENANT, session.id)).toEqual([]);

      model = calls('send_note', { to: 'kim', text: 'hello', ask_first: true });
      const flagged = await say(session, 'Tell Kim hello');
      await settled(flagged, 'waiting');
      expect((await pending(session)).action).toMatchObject({
        input: { to: 'kim', text: 'hello' },
        covers: [{ key: 'send_note', label: 'Send a note to kim' }],
      });
      expect(sent).toHaveLength(1);
    });

    it('in Manual, asks the first time each action is used, and not again once allowed in the chat', async () => {
      model = calls('send_note', { to: 'sam', text: 'hello' });
      const { session, reply } = await ask();
      await settled(reply, 'waiting');
      await approvals.decide(TENANT, (await pending(session)).id, { decision: 'approve' });
      await settled(reply, 'done');

      model = calls('send_note', { to: 'kim', text: 'hello', ask_first: true });
      await settled(await say(session, 'Tell Kim hello'), 'done');
      expect(sent.map((note) => note.to)).toEqual(['sam', 'kim']);

      model = calls('create_ticket', { teamId: 'team-7' });
      await settled(await say(session, 'File a ticket'), 'waiting');
      expect((await pending(session)).action.tool).toBe('create_ticket');

      // Another chat starts with no answers.
      model = calls('send_note', { to: 'sam', text: 'hello' });
      const other = await ask();
      await settled(other.reply, 'waiting');
    });

    describe('Always in this project', () => {
      beforeEach(() => {
        model = calls('send_note', { to: 'sam', text: 'hello' });
      });

      it("holds in the project's other chats, and not in other projects", async () => {
        const { session, reply } = await ask();
        await settled(reply, 'waiting');
        const decided = await approvals.decide(TENANT, (await pending(session)).id, {
          decision: 'approve',
          alwaysIn: 'project',
        });
        expect(decided.alwaysIn).toBe('project');
        await settled(reply, 'done');
        const allows = await listProjectAllows(harness.db.kysely, TENANT, session.projectId);
        expect(allows.map((each) => each.key)).toEqual(['send_note']);
        // Not a chat answer: it lives with the project.
        expect(await listAnswers(harness.db.kysely, TENANT, session.id)).toEqual([]);

        await settled((await ask()).reply, 'done');
        expect(sent).toHaveLength(2);

        const elsewhere = await projects.create(TENANT, { name: 'Elsewhere' });
        await settled((await ask('Tell Sam hello', elsewhere.id)).reply, 'waiting');
        expect(sent).toHaveLength(2);
      });

      it('lets the same question waiting in its other chats go ahead', async () => {
        const first = await ask();
        const second = await ask();
        await settled(first.reply, 'waiting');
        await settled(second.reply, 'waiting');
        await approvals.decide(TENANT, (await pending(first.session)).id, {
          decision: 'approve',
          alwaysIn: 'project',
        });
        await settled(first.reply, 'done');
        await settled(second.reply, 'done');
        expect(sent).toHaveLength(2);
        const [settledElsewhere] = await approvals.ofSession(TENANT, second.session.id);
        expect(settledElsewhere).toMatchObject({ status: 'done', alwaysIn: 'project' });
      });

      it('never overrides a Deny in a chat', async () => {
        const denied = await ask();
        await settled(denied.reply, 'waiting');
        await approvals.decide(TENANT, (await pending(denied.session)).id, { decision: 'decline' });
        await settled(denied.reply, 'done');

        const allowed = await ask();
        await settled(allowed.reply, 'waiting');
        await approvals.decide(TENANT, (await pending(allowed.session)).id, {
          decision: 'approve',
          alwaysIn: 'project',
        });
        await settled(allowed.reply, 'done');

        await settled(await say(denied.session, 'Tell Sam hello'), 'done');
        expect(sent).toHaveLength(1);
        expect((await lastReply(denied.session)).content).toContain('said no');
      });

      describe('with commands', () => {
        /** Asks in a new chat to run `command`, flagged, and waits for the question. */
        const askToRun = async (command: string) => {
          model = calls('run_command', { command, ask_first: true });
          const asked = await ask('Run it');
          await settled(asked.reply, 'waiting');
          return { ...asked, approval: await pending(asked.session) };
        };

        beforeEach(async () => {
          await setPermissionSettings(harness.db, systemClock, TENANT, { mode: 'auto' });
        });

        it('settles a waiting command elsewhere as held in the chat when its chat allowed part of it', async () => {
          const copying = await askToRun('cp a b');
          await approvals.decide(TENANT, copying.approval.id, { decision: 'approve' });
          await settled(copying.reply, 'done');
          model = calls('run_command', { command: 'rm -rf build && cp a b', ask_first: true });
          const both = await say(copying.session, 'Clean and copy');
          await settled(both, 'waiting');
          const waiting = await pending(copying.session);

          const removing = await askToRun('rm -rf dist');
          await approvals.decide(TENANT, removing.approval.id, {
            decision: 'approve',
            alwaysIn: 'project',
          });
          await settled(both, 'done');
          expect(await approvals.get(TENANT, waiting.id)).toMatchObject({ alwaysIn: 'chat' });
        });

        it('settles a waiting command that two project allows made at once cover together', async () => {
          const waiting = await askToRun('rm -rf build && cp a b');
          const removing = await askToRun('rm -rf dist');
          const copying = await askToRun('cp c d');
          await Promise.all(
            [removing, copying].map(({ approval }) =>
              approvals.decide(TENANT, approval.id, { decision: 'approve', alwaysIn: 'project' }),
            ),
          );
          await settled(waiting.reply, 'done');
          expect(await approvals.get(TENANT, waiting.approval.id)).toMatchObject({
            alwaysIn: 'project',
          });
          expect(commands).toContain('rm -rf build && cp a b');
        });
      });

      it('is told apart from Always in this chat on the decided card', async () => {
        const { session, reply } = await ask();
        await settled(reply, 'waiting');
        const decided = await approvals.decide(TENANT, (await pending(session)).id, {
          decision: 'approve',
        });
        expect(decided.alwaysIn).toBe('chat');
        await settled(reply, 'done');
        expect(await listProjectAllows(harness.db.kysely, TENANT, session.projectId)).toEqual([]);
        expect((await approvals.ofSession(TENANT, session.id))[0]?.alwaysIn).toBe('chat');
      });

      it('takes a place to hold only with an Always the card offers', async () => {
        const { session, reply } = await ask();
        await settled(reply, 'waiting');
        const asked = await pending(session);
        await expect(
          approvals.decide(TENANT, asked.id, { decision: 'decline', alwaysIn: 'project' }),
        ).rejects.toThrow('Only an Always');

        model = calls('place_order', { item: 'paper', irreversible: true });
        const order = await ask('Order paper');
        await settled(order.reply, 'waiting');
        await expect(
          approvals.decide(TENANT, (await pending(order.session)).id, {
            decision: 'approve',
            alwaysIn: 'chat',
          }),
        ).rejects.toThrow('whole project');
        expect((await approvals.get(TENANT, asked.id))?.status).toBe('pending');
      });
    });

    describe('irreversible actions', () => {
      const order = { item: 'paper', irreversible: true };

      it('in Manual, asks first, and Always in this project holds in its other chats', async () => {
        model = calls('place_order', order);
        const { session, reply } = await ask('Order paper');
        await settled(reply, 'waiting');
        expect((await pending(session)).action).toMatchObject({
          always: 'project',
          covers: [{ key: 'browser:shop.example' }],
        });
        await approvals.decide(TENANT, (await pending(session)).id, { decision: 'approve' });
        await settled(reply, 'done');
        const allows = await listProjectAllows(harness.db.kysely, TENANT, session.projectId);
        expect(allows.map((each) => each.key)).toEqual(['browser:shop.example']);
        // Not a chat answer: it lives with the project.
        expect(await listAnswers(harness.db.kysely, TENANT, session.id)).toEqual([]);

        const other = await ask('Order paper');
        expect(other.session.projectId).toBe(session.projectId);
        await settled(other.reply, 'done');
        expect(ordered).toEqual(['paper', 'paper']);

        // Asked in any of its chats, the agent lists it and takes it back.
        const tools = permissionTools(harness.db);
        const run = (name: string, input: unknown) => {
          const tool = tools.find((each) => each.name === name);
          if (!tool) throw new Error(`no ${name}`);
          return tool.run(input, {
            tenantId: TENANT,
            agentId: other.session.agentId,
            taskId: 'task',
            projectId: other.session.projectId,
            sessionId: other.session.id,
            callId: 'call-1',
            signal: new AbortController().signal,
          });
        };
        expect(await run('list_chat_permissions', {})).toEqual([
          {
            key: 'browser:shop.example',
            what: 'Irreversible actions on shop.example',
            answer: 'allowed',
            in: 'every chat in this project',
          },
        ]);
        expect(await run('revoke_chat_permission', { key: 'browser:shop.example' })).toEqual({
          revoked: true,
        });
        await settled(await say(session, 'Order more'), 'waiting');
      });

      it('Always in this project lets the same step waiting in its other chats go ahead', async () => {
        model = calls('place_order', order);
        const first = await ask('Order paper');
        const second = await ask('Order paper');
        await settled(first.reply, 'waiting');
        await settled(second.reply, 'waiting');
        await approvals.decide(TENANT, (await pending(first.session)).id, { decision: 'approve' });
        await settled(first.reply, 'done');
        await settled(second.reply, 'done');
        expect(ordered).toEqual(['paper', 'paper']);
      });

      it('Allow once acts this time only, and Deny answers just the call', async () => {
        model = calls('place_order', order);
        const { session, reply } = await ask('Order paper');
        await settled(reply, 'waiting');
        await approvals.decide(TENANT, (await pending(session)).id, {
          decision: 'approve',
          once: true,
        });
        await settled(reply, 'done');

        const again = await say(session, 'Order more');
        await settled(again, 'waiting');
        await approvals.decide(TENANT, (await pending(session)).id, {
          decision: 'decline',
          once: true,
        });
        await settled(again, 'done');
        expect(ordered).toEqual(['paper']);
        expect(await listAnswers(harness.db.kysely, TENANT, session.id)).toEqual([]);
        expect(await listProjectAllows(harness.db.kysely, TENANT, session.projectId)).toEqual([]);

        // Neither was remembered: it asks again.
        await settled(await say(session, 'Order more'), 'waiting');
      });

      it('acts without asking when the agent says the step can be undone', async () => {
        model = calls('place_order', { item: 'paper' });
        const { session, reply } = await ask('Add paper to the basket');
        await settled(reply, 'done');
        expect(await approvals.ofSession(TENANT, session.id)).toEqual([]);
      });

      it('journals each step as an effect, and the same step twice acts twice', async () => {
        await setPermissionSettings(harness.db, systemClock, TENANT, { mode: 'auto' });
        // Two turns with the same call, as when an agent adds two of a thing.
        model = new MockLanguageModelV4({
          doStream: async ({ prompt }) =>
            prompt.filter((each) => each.role === 'tool').length < 2
              ? toolCall('place_order', JSON.stringify({ item: 'paper' }))
              : answer('Added two.'),
        });
        const { reply } = await ask('Add two packs of paper');
        await settled(reply, 'done');
        expect(ordered).toEqual(['paper', 'paper']);
        const effects = await harness.db.kysely
          .selectFrom('side_effects')
          .select(['kind', 'status'])
          .where('task_id', '=', reply.taskId ?? '')
          .execute();
        expect(effects).toEqual([
          { kind: 'place_order', status: 'succeeded' },
          { kind: 'place_order', status: 'succeeded' },
        ]);
      });

      it('acts only where it was asked: not once the tab is on another site', async () => {
        model = calls('place_order', order);
        const { session, reply } = await ask('Order paper');
        await settled(reply, 'waiting');
        const asked = await pending(session);
        expect(asked.action.input).toEqual({ ...order, tab: 'tab-1' });
        shopSite = 'other.example';
        await approvals.decide(TENANT, asked.id, { decision: 'approve', once: true });
        await settled(reply, 'done');
        expect(ordered).toEqual([]);
        expect((await lastReply(session)).content).toContain('another site');
      });

      it('hands a step to the user in any mode, and carries on once it is done', async () => {
        await setPermissionSettings(harness.db, systemClock, TENANT, { mode: 'auto' });
        model = calls('hand_over', {});
        const { session, reply } = await ask('Sign in for me');
        await settled(reply, 'waiting');
        const asked = await pending(session);
        expect(asked.action).toMatchObject({
          label: 'Sign in to shop.example',
          once: true,
          handover: { reason: 'sign-in', site: 'shop.example', tabId: 'tab-1' },
        });
        expect((await approvals.pendingOf(TENANT, 'handover')).map((each) => each.id)).toEqual([
          asked.id,
        ]);
        await approvals.decide(TENANT, asked.id, { decision: 'approve', once: true });
        await settled(reply, 'done');
        expect(ordered).toEqual(['signed in']);
        expect(await approvals.pendingOf(TENANT, 'handover')).toEqual([]);
        // Every handover asks: the next one waits again.
        await settled(await say(session, 'Sign in again'), 'waiting');
      });

      it('takes Allow once only where the card offers it', async () => {
        model = calls('send_note', { to: 'sam', text: 'hello' });
        const { session, reply } = await ask();
        await settled(reply, 'waiting');
        await expect(
          approvals.decide(TENANT, (await pending(session)).id, {
            decision: 'approve',
            once: true,
          }),
        ).rejects.toThrow('rest of the chat');
      });
    });

    it('takes one answer when two arrive at once', async () => {
      model = calls('send_note', { to: 'sam', text: 'hello' });
      const { session, reply } = await ask();
      await settled(reply, 'waiting');
      const { id } = await pending(session);
      const results = await Promise.allSettled([
        approvals.decide(TENANT, id, { decision: 'approve' }),
        approvals.decide(TENANT, id, { decision: 'decline' }),
      ]);
      const taken = results.flatMap((result) =>
        result.status === 'fulfilled' ? [result.value.status] : [],
      );
      expect(taken).toHaveLength(1);
      await settled(reply, 'done');
      const approved = taken[0] === 'approved';
      expect((await approvals.get(TENANT, id))?.status).toBe(approved ? 'done' : 'declined');
      expect(sent).toHaveLength(approved ? 1 : 0);
      const answers = await listAnswers(harness.db.kysely, TENANT, session.id);
      expect(answers.map((each) => each.answer)).toEqual([approved ? 'allow' : 'deny']);
    });

    it('declines a waiting command that a Deny of a name inside it refuses', async () => {
      await setPermissionSettings(harness.db, systemClock, TENANT, { mode: 'auto' });
      const commandsAsked = ['rm -rf build', "bash -c 'rm -rf dist'"];
      model = new MockLanguageModelV4({
        doStream: async ({ prompt }) => {
          if (lastToolOutput(prompt)) return answer('Done what I could.');
          return {
            stream: simulateReadableStream({
              chunks: commandsAsked.map((command, index) => ({
                type: 'tool-call' as const,
                toolCallId: `call-${index}`,
                toolName: 'run_command',
                input: JSON.stringify({ command, ask_first: true }),
              })),
            }),
          };
        },
      });
      const { session, reply } = await ask('Clean up');
      await settled(reply, 'waiting');
      const asked = await approvals.ofSession(TENANT, session.id);
      const byCommand = (start: string) =>
        asked.find((each) => String(each.action.input.command).startsWith(start));
      const plain = byCommand('rm');
      const wrapped = byCommand('bash');
      if (!plain || !wrapped) throw new Error('expected both commands asked about');
      await approvals.decide(TENANT, plain.id, { decision: 'decline' });
      expect((await approvals.get(TENANT, wrapped.id))?.status).toBe('declined');
      await settled(reply, 'done');
      expect(commands).toEqual([]);
    });

    it('holds a refusal for the rest of the chat, without asking again', async () => {
      await setPermissionSettings(harness.db, systemClock, TENANT, { mode: 'auto' });
      model = calls('send_note', { to: 'sam', text: 'hello', ask_first: true });
      const { session, reply } = await ask();
      await settled(reply, 'waiting');
      await approvals.decide(TENANT, (await pending(session)).id, { decision: 'decline' });
      await settled(reply, 'done');

      model = calls('send_note', { to: 'kim', text: 'hello' });
      const again = await say(session, 'Tell Kim hello');
      await settled(again, 'done');
      expect(sent).toEqual([]);
      expect(await approvals.ofSession(TENANT, session.id)).toHaveLength(1);
      expect((await lastReply(session)).content).toContain('the user said no to');

      // Taking back an Allow never lifts a refusal.
      model = calls('revoke_chat_permission', { key: 'send_note' });
      await settled(await say(session, 'Forget that'), 'done');
      expect((await lastReply(session)).content).toContain('"revoked":false');
    });

    it('lifts a refusal only when the user confirms it, for that one question', async () => {
      await setPermissionSettings(harness.db, systemClock, TENANT, { mode: 'auto' });
      model = calls('send_note', { to: 'sam', text: 'hello', ask_first: true });
      const { session, reply } = await ask();
      await settled(reply, 'waiting');
      await approvals.decide(TENANT, (await pending(session)).id, { decision: 'decline' });
      await settled(reply, 'done');
      const refused = async () =>
        (await listAnswers(harness.db.kysely, TENANT, session.id)).map((each) => each.answer);

      // Asked even in Auto; keeping the refusal leaves it in place.
      model = calls('lift_chat_refusal', { key: 'send_note' });
      const kept = await say(session, 'Actually, notes are fine now');
      await settled(kept, 'waiting');
      const first = await pending(session);
      expect(first.action).toMatchObject({
        once: true,
        covers: [],
        // Named as the user saw it when they refused it.
        label: 'Allow Send a note to sam again?',
      });
      await approvals.decide(TENANT, first.id, { decision: 'decline' });
      await settled(kept, 'done');
      expect(await refused()).toEqual(['deny']);

      // Allowed: the refusal goes, and the answer to the question itself isn't kept.
      const lifted = await say(session, 'Really, notes are fine now');
      await settled(lifted, 'waiting');
      await approvals.decide(TENANT, (await pending(session)).id, { decision: 'approve' });
      await settled(lifted, 'done');
      expect((await lastReply(session)).content).toContain('"lifted":true');
      expect(await refused()).toEqual([]);

      model = calls('send_note', { to: 'kim', text: 'hello' });
      await settled(await say(session, 'Tell Kim hello'), 'done');
      expect(sent.map((note) => note.to)).toEqual(['kim']);
    });

    it('names the exact command a lift would allow again', async () => {
      await setPermissionSettings(harness.db, systemClock, TENANT, { mode: 'auto' });
      model = calls('run_command', { command: "bash -c 'rm -rf dist'", ask_first: true });
      const { session, reply } = await ask('Clean dist');
      await settled(reply, 'waiting');
      await approvals.decide(TENANT, (await pending(session)).id, { decision: 'decline' });
      await settled(reply, 'done');
      const [refused] = await listAnswers(harness.db.kysely, TENANT, session.id);
      if (!refused) throw new Error('expected the refusal');

      model = calls('lift_chat_refusal', { key: refused.key });
      await settled(await say(session, 'That is fine now'), 'waiting');
      expect((await pending(session)).action.label).toBe(
        "Allow the command “bash -c 'rm -rf dist'” again?",
      );
    });

    it('holds a refused command against every way of running it', async () => {
      await setPermissionSettings(harness.db, systemClock, TENANT, { mode: 'auto' });
      model = calls('run_command', { command: 'rm -rf build', ask_first: true });
      const { session, reply } = await ask('Clean the build');
      await settled(reply, 'waiting');
      await approvals.decide(TENANT, (await pending(session)).id, { decision: 'decline' });
      await settled(reply, 'done');

      model = calls('run_command', { command: "bash -c 'rm -rf build'" });
      await settled(await say(session, 'Clean it another way'), 'done');
      expect((await lastReply(session)).content).toContain('the user said no to rm commands');

      // A command line it can't read by name is asked about as that exact line.
      model = calls('run_command', { command: "bash -c 'ls'", ask_first: true });
      await settled(await say(session, 'List'), 'waiting');
      expect((await pending(session)).action.covers).toEqual([
        { key: expect.stringMatching(/^run_command#/), label: "the command “bash -c 'ls'”" },
      ]);
      expect(commands).toEqual([]);
    });

    it('asks before a command the agent flags, and an answer covers that command name', async () => {
      await setPermissionSettings(harness.db, systemClock, TENANT, { mode: 'auto' });
      model = calls('run_command', { command: 'ls' });
      const { session, reply } = await ask('List the files');
      await settled(reply, 'done');

      model = calls('run_command', { command: 'cd app && rm -rf build', ask_first: true });
      const risky = await say(session, 'Clean the build');
      await settled(risky, 'waiting');
      expect((await pending(session)).action.covers).toEqual([
        { key: 'run_command:rm', label: 'rm commands' },
      ]);
      await approvals.decide(TENANT, (await pending(session)).id, { decision: 'approve' });
      await settled(risky, 'done');

      model = calls('run_command', { command: 'rm -rf dist', ask_first: true });
      await settled(await say(session, 'Clean dist'), 'done');
      model = calls('run_command', { command: 'git push', ask_first: true });
      await settled(await say(session, 'Push'), 'waiting');
      expect(commands).toEqual(['ls', 'cd app && rm -rf build', 'rm -rf dist']);
    });

    it('lets the user see and take back an answer by asking the agent', async () => {
      model = calls('send_note', { to: 'sam', text: 'hello' });
      const { session, reply } = await ask();
      await settled(reply, 'waiting');
      await approvals.decide(TENANT, (await pending(session)).id, { decision: 'approve' });
      await settled(reply, 'done');

      model = calls('list_chat_permissions', {});
      await settled(await say(session, 'What may you do here?'), 'done');
      expect((await lastReply(session)).content).toContain('"answer":"allowed"');
      model = calls('revoke_chat_permission', { key: 'send_note' });
      await settled(await say(session, 'Ask me before sending notes again'), 'done');
      expect((await lastReply(session)).content).toContain('"revoked":true');

      model = calls('send_note', { to: 'kim', text: 'hello' });
      await settled(await say(session, 'Tell Kim hello'), 'waiting');
      expect(sent).toHaveLength(1);
    });
  });

  describe("a CLI agent's held call", () => {
    /** The release gate as a CLI agent's task gets it, with how often it moved on. */
    const holdGate = async (
      tool = sendNote,
      askFirst = false,
      mode: 'auto' | 'manual' = 'manual',
    ) => {
      const { session } = await agents.hire(TENANT, { roleId: 'content-writer' });
      const task = await transaction(harness.db, (tx) =>
        harness.tasks.create(tx, {
          tenantId: TENANT,
          kind: HELD,
          goal: 'Tell Sam hello',
          doneWhen: 'Sent',
          trigger: { kind: 'user' },
          owner: 'user',
          scope: { tools: [], connectors: [], mode },
          budget: {},
          agentId: session.agentId,
          sessionId: session.id,
        }),
      );
      const context = createStageContext(
        { db: harness.db, clock: systemClock, tasks: harness.tasks, gate: new StepGate() },
        task,
        'work',
        1,
        [],
        new AbortController().signal,
        { add: () => {} },
      );
      const decided = { count: 0 };
      const waited = { count: 0 };
      const hold = { fails: false };
      const release = releaseGate({ db: harness.db, approvals }, context, session.agentId, {
        kind: 'hold',
        onHold: async () => {
          if (hold.fails) throw new Error('Database unavailable');
        },
        onWaited: async () => {
          waited.count++;
        },
        onDecided: async () => {
          decided.count++;
        },
      });
      const call = (
        signal = new AbortController().signal,
        flagged = askFirst,
        input = { to: 'sam', text: 'hello' },
      ) =>
        release(
          tool,
          input,
          'Send a note to sam',
          { ...toolContextOf(context, 'call-1'), signal },
          flagged,
        );
      const waiting = () => expect.poll(() => pending(session).catch(() => undefined));
      return { session, task, context, call, decided, waited, hold, waiting };
    };

    it('stays open until the user decides, then runs the action once', async () => {
      const { session, call, decided, waiting } = await holdGate();
      const held = call();
      await waiting().toBeDefined();
      expect(sent).toEqual([]);
      await approvals.decide(TENANT, (await pending(session)).id, { decision: 'approve' });
      await expect(held).resolves.toEqual({ ok: true, value: { sent: true } });
      expect(decided.count).toBe(1);
      // Called again, as after a restart, it answers from the record without acting twice.
      await expect(call()).resolves.toEqual({ ok: true, value: { sent: true } });
      expect(sent).toHaveLength(1);
      expect(decided.count).toBe(1);
    });

    it('asks once before installing a program a call needs, in any mode, and never after a no', async () => {
      let missing = true;
      const opened: unknown[] = [];
      const open = defineTool({
        ...sendNote,
        external: undefined,
        askFirst: {
          install: async () => (missing ? ('chrome' as const) : undefined),
          covers: () => [],
          describe: async () => 'Install Google Chrome to browse the web',
        },
        run: async (input) => {
          missing = false;
          opened.push(input);
          return { opened: true };
        },
      });
      const refused = await holdGate(open, false, 'auto');
      const no = refused.call();
      await refused.waiting().toMatchObject({ action: { install: 'chrome', covers: [] } });
      const asked = await pending(refused.session);
      await approvals.decide(TENANT, asked.id, { decision: 'decline', once: true });
      await expect(no).resolves.toMatchObject({ ok: false });
      // Not asked again in the same reply.
      await expect(refused.call()).resolves.toMatchObject({ ok: false });
      expect(await approvals.ofSession(TENANT, refused.session.id)).toHaveLength(1);
      expect(opened).toEqual([]);

      const allowed = await holdGate(open, false, 'auto');
      const yes = allowed.call();
      await allowed.waiting().toBeDefined();
      const again = await pending(allowed.session);
      await approvals.decide(TENANT, again.id, { decision: 'approve', once: true });
      await expect(yes).resolves.toEqual({ ok: true, value: { opened: true } });
      // It is there now: nothing left to ask.
      await expect(allowed.call()).resolves.toEqual({ ok: true, value: { opened: true } });
      expect(opened).toHaveLength(2);
      expect(await approvals.ofSession(TENANT, allowed.session.id)).toHaveLength(1);
    });

    describe('that needs a program installed', () => {
      /** Opens pages once Chrome is there, and gets it on the first run that doesn't fail. */
      const opener = () => {
        const chrome = { missing: true, failures: 0 };
        const opened: string[] = [];
        const tool = defineTool({
          ...sendNote,
          external: undefined,
          askFirst: {
            install: async () => (chrome.missing ? ('chrome' as const) : undefined),
            covers: () => [],
          },
          run: async (input) => {
            if (chrome.failures-- > 0) throw new Error('The download failed');
            chrome.missing = false;
            const { to } = z.object({ to: z.string() }).parse(input);
            opened.push(to);
            return { opened: to };
          },
        });
        return { chrome, opened, tool };
      };
      const page = (to: string) => ({ to, text: '' });
      const yes = { decision: 'approve', once: true } as const;

      it('tries again after a failed download, without asking again', async () => {
        const { chrome, opened, tool } = opener();
        chrome.failures = 1;
        const { session, call, waiting } = await holdGate(tool);
        const first = call(undefined, false, page('a'));
        await waiting().toBeDefined();
        await approvals.decide(TENANT, (await pending(session)).id, yes);
        await expect(first).rejects.toThrow('The download failed');
        await expect(call(undefined, false, page('b'))).resolves.toEqual({
          ok: true,
          value: { opened: 'b' },
        });
        expect(opened).toEqual(['b']);
        expect(await approvals.ofSession(TENANT, session.id)).toHaveLength(1);
      });

      it('runs every call that waited on the one answer, each as itself', async () => {
        const { opened, tool } = opener();
        const { session, call, waiting } = await holdGate(tool);
        const first = call(undefined, false, page('a'));
        await waiting().toBeDefined();
        const second = call(undefined, false, page('b'));
        await approvals.decide(TENANT, (await pending(session)).id, yes);
        await expect(first).resolves.toEqual({ ok: true, value: { opened: 'a' } });
        await expect(second).resolves.toEqual({ ok: true, value: { opened: 'b' } });
        expect(opened.sort()).toEqual(['a', 'b']);
      });

      it('is a question that ends by itself once the program is there another way', async () => {
        const { chrome, opened, tool } = opener();
        const { session, call, waiting } = await holdGate(tool);
        const held = call(undefined, false, page('a'));
        await waiting().toBeDefined();
        chrome.missing = false;
        const [question] = await approvals.pendingOf(TENANT, 'install');
        expect(question?.sessionId).toBe(session.id);
        expect(await approvals.pendingOf(TENANT, 'handover')).toEqual([]);
        await approvals.decide(TENANT, question?.id ?? '', yes);
        await expect(held).resolves.toEqual({ ok: true, value: { opened: 'a' } });
        expect(opened).toEqual(['a']);
      });
    });

    it('runs flagged sandbox work again when called again, without asking again', async () => {
      const note = defineTool({ ...sendNote, external: undefined });
      const { session, call, waiting } = await holdGate(note, true);
      const held = call();
      await waiting().toBeDefined();
      await approvals.decide(TENANT, (await pending(session)).id, { decision: 'approve' });
      await expect(held).resolves.toEqual({ ok: true, value: { sent: true } });
      // The same command again, as after a fix, is new work: it runs, covered by the answer.
      await expect(call()).resolves.toEqual({ ok: true, value: { sent: true } });
      expect(sent).toHaveLength(2);
      expect(await approvals.ofSession(TENANT, session.id)).toHaveLength(1);
    });

    it('never runs an action twice when it ran unasked and is then asked about', async () => {
      const { session, call, waiting } = await holdGate(sendNote, false, 'auto');
      await expect(call()).resolves.toEqual({ ok: true, value: { sent: true } });
      const held = call(undefined, true);
      await waiting().toBeDefined();
      await approvals.decide(TENANT, (await pending(session)).id, { decision: 'approve' });
      await expect(held).resolves.toEqual({ ok: true, value: { sent: true } });
      expect(sent).toHaveLength(1);
    });

    it('replays an action an older engine carried out under its approval, without acting again', async () => {
      const { session, task, context } = await holdGate();
      const input = { to: 'sam', text: 'hello' };
      const approval = await transaction(harness.db, (tx) =>
        approvals.add(tx, {
          tenantId: TENANT,
          sessionId: session.id,
          taskId: task.id,
          agentId: session.agentId,
          actionKey: actionKey('send_note', input),
          action: {
            tool: 'send_note',
            actionType: 'note.send',
            label: 'Send',
            input,
            covers: [],
            refusedBy: [],
            once: false,
            always: 'chat',
          },
        }),
      );
      await approvals.decide(TENANT, approval.id, { decision: 'approve' });
      // Carried out under the approval's own key, then the engine restarted.
      await context.effect({
        key: `approved:${approval.id}`,
        kind: 'note.send',
        intent: { tool: 'send_note' },
        schema: ToolOutput,
        perform: async (): Promise<ToolOutput> => {
          sent.push(input);
          return { ok: true, value: { sent: true } };
        },
      });
      const restarted = createStageContext(
        { db: harness.db, clock: systemClock, tasks: harness.tasks, gate: new StepGate() },
        task,
        'work',
        2,
        await readJournal(harness.db, TENANT, task.id),
        new AbortController().signal,
        { add: () => {} },
      );
      const release = releaseGate({ db: harness.db, approvals }, restarted, session.agentId, {
        kind: 'park',
      });
      await expect(
        release(sendNote, input, 'Send a note to sam', toolContextOf(restarted, 'call-1'), false),
      ).resolves.toEqual({ ok: true, value: { sent: true } });
      expect(sent).toHaveLength(1);
    });

    it('replays a page step it carried out once approved, without acting again', async () => {
      const { session, task, context } = await holdGate();
      const order = { item: 'paper', irreversible: true };
      const held = releaseGate({ db: harness.db, approvals }, context, session.agentId, {
        kind: 'hold',
        onHold: async () => {},
        onWaited: async () => {},
        onDecided: async () => {},
      })(placeOrder, order, 'Order paper', toolContextOf(context, 'turn-1'), false);
      await expect.poll(() => pending(session).catch(() => undefined)).toBeDefined();
      await approvals.decide(TENANT, (await pending(session)).id, { decision: 'approve' });
      await expect(held).resolves.toEqual({ ok: true, value: { ordered: true } });

      // The engine stopped before the turn was recorded, so the call comes again.
      const restarted = createStageContext(
        { db: harness.db, clock: systemClock, tasks: harness.tasks, gate: new StepGate() },
        task,
        'work',
        2,
        await readJournal(harness.db, TENANT, task.id),
        new AbortController().signal,
        { add: () => {} },
      );
      const replay = releaseGate({ db: harness.db, approvals }, restarted, session.agentId, {
        kind: 'park',
      });
      await expect(
        replay(placeOrder, order, 'Order paper', toolContextOf(restarted, 'turn-1'), false),
      ).resolves.toEqual({ ok: true, value: { ordered: true } });
      expect(ordered).toEqual(['paper']);
      // Another call of the same step is new: it is asked about again.
      await expect(
        replay(placeOrder, order, 'Order paper', toolContextOf(restarted, 'turn-2'), false),
      ).rejects.toBeInstanceOf(ApprovalWait);
      expect(ordered).toEqual(['paper']);
    });

    it('takes Deny on a page step as the answer for that call only', async () => {
      const { session, context } = await holdGate();
      const release = releaseGate({ db: harness.db, approvals }, context, session.agentId, {
        kind: 'park',
      });
      const order = { item: 'paper', irreversible: true };
      const asking = (call: string) =>
        release(placeOrder, order, 'Order paper', toolContextOf(context, call), false);
      await expect(asking('turn-1')).rejects.toBeInstanceOf(ApprovalWait);
      await approvals.decide(TENANT, (await pending(session)).id, {
        decision: 'decline',
        once: true,
      });
      await expect(asking('turn-1')).resolves.toMatchObject({
        ok: false,
        error: expect.stringContaining('declined'),
      });
      // The same step in a later call is asked about again, not refused.
      await expect(asking('turn-2')).rejects.toBeInstanceOf(ApprovalWait);
      expect(ordered).toEqual([]);
    });

    it('answers a question asked before chat-wide answers for its whole tool', async () => {
      const { session, task } = await holdGate();
      const input = { to: 'sam', text: 'hello' };
      const old = await transaction(harness.db, (tx) =>
        approvals.add(tx, {
          tenantId: TENANT,
          sessionId: session.id,
          taskId: task.id,
          agentId: session.agentId,
          actionKey: actionKey('send_note', input),
          action: {
            tool: 'send_note',
            actionType: 'note.send',
            label: 'Send',
            input,
            covers: [],
            refusedBy: [],
            once: false,
            always: 'chat',
          },
        }),
      );
      await approvals.decide(TENANT, old.id, { decision: 'decline' });
      expect(await listAnswers(harness.db.kysely, TENANT, session.id)).toMatchObject([
        { key: 'send_note', answer: 'deny' },
      ]);
    });

    /** A chat message and the reply a CLI agent's task fills, split at its decisions. */
    const cliReplies = async () => {
      const { session, task, context } = await holdGate();
      const [message, reply] = await transaction(harness.db, async (tx) => {
        const base = { tenantId: TENANT, sessionId: session.id, attachments: [] };
        return [
          await chat.insertMessage(tx, {
            ...base,
            author: 'user',
            agentId: null,
            taskId: null,
            replyTo: null,
            content: 'Tell Sam hello',
            status: 'complete',
          }),
          await chat.insertMessage(tx, {
            ...base,
            author: 'agent',
            agentId: session.agentId,
            taskId: task.id,
            replyTo: null,
            content: '',
            status: 'streaming',
          }),
        ];
      });
      const deps = { db: harness.db, events: harness.events, chat };
      const replies = await ReplyMessages.open(deps, context, message, reply.id);
      return { session, context, message, reply, replies };
    };

    it('moves what the agent does after the decision below the card', async () => {
      const { message, reply, replies } = await cliReplies();
      const call = {
        type: 'tool' as const,
        id: 'c1',
        tool: 'send_note',
        kind: 'other' as const,
        label: 'Send a note',
      };
      replies.delta('Sending it.');
      replies.step({ ...call, state: 'running' });
      await replies.hold();
      // While the user decides, the reply above the card is done, so the chat can take a message.
      expect(await chat.getMessage(TENANT, reply.id)).toMatchObject({ status: 'complete' });
      await replies.next();
      replies.step({ ...call, state: 'done' });
      replies.delta('Sent.');
      await replies.save({});
      // The held call shows as its card, not as a step still running above it.
      expect(await chat.getMessage(TENANT, reply.id)).toMatchObject({
        content: 'Sending it.',
        steps: [],
        status: 'complete',
      });
      expect(await chat.getMessage(TENANT, replies.id)).toMatchObject({
        content: 'Sent.',
        steps: [{ ...call, at: 0, state: 'done' }],
        replyTo: message.id,
      });
    });

    it('continues calls decided together in one message, without repeating the reply', async () => {
      const { session, reply, replies } = await cliReplies();
      replies.delta('Sending both.');
      await Promise.all([replies.hold(), replies.hold()]);
      await Promise.all([replies.next(), replies.next()]);
      // The agent said nothing more: its whole reply was the text above the cards.
      replies.finish('Sending both.');
      await replies.save({});
      const agentMessages = (await chat.listMessages(TENANT, session.id)).filter(
        (each) => each.taskId === reply.taskId && each.id !== reply.id,
      );
      expect(agentMessages.map((each) => each.id)).toEqual([replies.id]);
      expect(agentMessages[0]?.content).toBe('');
      expect(await chat.getMessage(TENANT, reply.id)).toMatchObject({ content: 'Sending both.' });
    });

    it('expires the call the agent hung up on, and moves the reply on', async () => {
      const { session, call, decided, waiting } = await holdGate();
      const hangUp = new AbortController();
      const held = call(hangUp.signal);
      await waiting().toBeDefined();
      const approval = await pending(session);
      hangUp.abort();
      await held.catch(() => undefined);
      expect(await approvals.get(TENANT, approval.id)).toMatchObject({ status: 'expired' });
      expect(decided.count).toBe(1);
      expect(sent).toEqual([]);
    });

    it('stops a message the run before a crash moved on to, once the rerun finishes', async () => {
      const { context, message, reply, replies } = await cliReplies();
      await replies.hold();
      await replies.next();
      const leftover = replies.id;
      // The CLI agent starts over after a crash, so the rerun writes to the first message again.
      const deps = { db: harness.db, events: harness.events, chat };
      const journal = await readJournal(harness.db, TENANT, context.task.id);
      const rerunContext = createStageContext(
        { db: harness.db, clock: systemClock, tasks: harness.tasks, gate: new StepGate() },
        context.task,
        'work',
        1,
        journal,
        new AbortController().signal,
        { add: () => {} },
      );
      const rerun = await ReplyMessages.open(deps, rerunContext, message, reply.id);
      expect(rerun.id).toBe(reply.id);
      await rerun.save({ status: 'complete' });
      await rerun.stopLeftovers();
      expect(await chat.getMessage(TENANT, leftover)).toMatchObject({ status: 'stopped' });
    });

    it('answers a failed action with its failure when asked again, never running it twice', async () => {
      const attempts: unknown[] = [];
      const failing = defineTool({
        name: 'send_note',
        group: 'web',
        description: 'Send a note to someone',
        input: z.object({ to: z.string(), text: z.string() }),
        label: ({ to }) => `Send a note to ${to}`,
        external: { actionType: 'note.send' },
        run: async (input) => {
          attempts.push(input);
          throw new Error('Mail server down');
        },
      });
      const { session, call, waiting } = await holdGate(failing);
      const held = call();
      await waiting().toBeDefined();
      await approvals.decide(TENANT, (await pending(session)).id, { decision: 'approve' });
      const failed = { ok: false, error: 'Mail server down' };
      await expect(held).resolves.toEqual(failed);
      await expect(call()).resolves.toEqual(failed);
      expect(attempts).toHaveLength(1);
    });

    it('stops waiting for the user even when starting to wait fails', async () => {
      const { call, waited, hold } = await holdGate();
      hold.fails = true;
      await expect(call()).rejects.toThrow('Database unavailable');
      expect(waited.count).toBe(1);
    });

    it('stops waiting for the user even when waiting for the decision fails', async () => {
      const { session, call, waited, waiting } = await holdGate();
      const held = call();
      await waiting().toBeDefined();
      const approval = await pending(session);
      await harness.db.kysely.deleteFrom('approvals').where('id', '=', approval.id).execute();
      harness.events.emit({ tenantId: TENANT, event: { type: 'approval', approval } });
      await expect(held).rejects.toThrow('Not found');
      expect(waited.count).toBe(1);
    });

    it('expires what the agent stopped waiting for, and never acts on it', async () => {
      const { session, task, call, decided, waited, waiting } = await holdGate();
      const held = call();
      await waiting().toBeDefined();
      const approval = await pending(session);
      await approvals.expirePending(TENANT, { taskId: task.id });
      await expect(held).resolves.toMatchObject({
        ok: false,
        error: expect.stringContaining('in time'),
      });
      // Nobody carries on, but the call no longer waits for the user.
      expect(decided.count).toBe(0);
      expect(waited.count).toBe(1);
      expect(events).toContainEqual({
        type: 'approval',
        approval: { ...approval, status: 'expired' },
      });
      await expect(approvals.decide(TENANT, approval.id, { decision: 'approve' })).rejects.toThrow(
        'Already decided',
      );
      expect(sent).toEqual([]);
      // Asked again, as after a restart or on another model, it is a new question.
      const again = call();
      await waiting().toMatchObject({ id: expect.not.stringMatching(approval.id) });
      await approvals.decide(TENANT, (await pending(session)).id, { decision: 'approve' });
      await expect(again).resolves.toEqual({ ok: true, value: { sent: true } });
      expect(sent).toHaveLength(1);
    });
  });

  // These start a stand-in CLI that is a script, which tippi never runs on Windows.
  describe.skipIf(process.platform === 'win32')('with Claude Code', () => {
    let originalPath: string | undefined;

    beforeEach(async () => {
      const bin = await mkdtemp(join(tmpdir(), 'tippi-bin-'));
      await copyFile(new URL('./fixtures/fake-claude.mjs', import.meta.url), join(bin, 'claude'));
      await chmod(join(bin, 'claude'), 0o755);
      originalPath = process.env.PATH;
      process.env.PATH = [bin, originalPath].join(delimiter);
    });

    afterEach(() => {
      process.env.PATH = originalPath;
    });

    /** Send `content` to an agent on Claude Code, and read the task writing its reply. */
    const askClaude = async (content: string, models = [CLAUDE_CODE]) => {
      const { session } = await agents.hire(TENANT, { roleId: 'content-writer', models });
      const { reply } = await service.send(TENANT, session.id, { content, attachments: [] });
      const taskId = reply.taskId;
      if (!taskId) throw new Error('reply without a task');
      const task = async () => {
        const found = await harness.tasks.get(TENANT, taskId);
        if (!found) throw new Error('no task');
        return found;
      };
      return { session, reply, task };
    };

    it('shows the chat waiting for the user while a call is held, then working once decided', async () => {
      const { session, reply, task } = await askClaude('Send the note');
      await expect
        .poll(async () => chatActivityOf(await task()), { timeout: 5000 })
        .toBe('waiting');
      const approval = await pending(session);
      // Still running: Claude Code holds the call open rather than the task sleeping.
      expect(await task()).toMatchObject({
        state: 'running',
        waitingFor: { kind: 'approval', approvalId: approval.id },
      });
      expect(sent).toEqual([]);

      await approvals.decide(TENANT, approval.id, { decision: 'approve' });
      await settled(reply, 'done');
      expect(sent).toHaveLength(1);
      const shown = events.flatMap((event) =>
        event.type === 'task' && event.task.id === reply.taskId
          ? [`${event.task.state}:${event.task.waitingFor?.kind ?? 'none'}`]
          : [],
      );
      // Waiting while held, then working again as soon as the user decided, until done.
      expect(shown).toContain('running:approval');
      const fromHold = shown.slice(shown.indexOf('running:approval'));
      expect(fromHold.slice(0, 2)).toEqual(['running:approval', 'running:none']);
      expect(fromHold.at(-1)).toBe('done:none');
    });

    it('records that it found nothing new, unless it then failed and another model replied', async () => {
      const { reply, task } = await askClaude('Find nothing');
      await settled(reply, 'done');
      expect((await task()).result).toEqual({ replyId: reply.id, nothingNew: true });

      model = new MockLanguageModelV4({ doStream: async () => answer('New email.') });
      const failing = await askClaude('Find nothing and fail', [CLAUDE_CODE, TEST_MODEL]);
      await settled(failing.reply, 'done');
      expect((await chat.getMessage(TENANT, failing.reply.id))?.content).toContain('New email.');
      expect((await failing.task()).result).toEqual({ replyId: failing.reply.id });
    });

    it('keeps the chat waiting until every call held side by side is decided', async () => {
      // Two tools, so one answer doesn't cover the other call.
      const { session, reply, task } = await askClaude('Send a note and file a ticket');
      const undecided = async () =>
        (await approvals.ofSession(TENANT, session.id)).filter((each) => each.status === 'pending');
      await expect.poll(async () => (await undecided()).length, { timeout: 5000 }).toBe(2);
      const heldId = async () => {
        const { waitingFor } = await task();
        return waitingFor?.kind === 'approval' ? waitingFor.approvalId : undefined;
      };
      await expect.poll(heldId).toBeDefined();

      const first = await heldId();
      if (!first) throw new Error('no call held');
      await approvals.decide(TENANT, first, { decision: 'approve' });
      const [other] = await undecided();
      if (!other) throw new Error('no call left held');
      await expect.poll(heldId).toBe(other.id);
      expect(chatActivityOf(await task())).toBe('waiting');

      await approvals.decide(TENANT, other.id, { decision: 'approve' });
      await settled(reply, 'done');
      expect(sent).toHaveLength(1);
      expect(ran).toEqual(['create_ticket']);
      expect((await task()).waitingFor).toBeNull();
    });
  });

  describe('notifications', () => {
    let notifier: Notifier;
    let notices: DesktopNotice[];

    beforeEach(() => {
      notifier = new Notifier({
        db: harness.db,
        clock: systemClock,
        events: harness.events,
        agents,
        chat,
        approvals,
      });
      notices = [];
      notifier.start(TENANT, (notice) => notices.push(notice));
    });

    const posted = () => notices.filter((notice) => notice.event === 'notify');
    /** Wait until the task's event went out, then until the notifier handled it. */
    const handled = async (reply: Message, state: string) => {
      await expect
        .poll(
          () =>
            events.some(
              (event) =>
                event.type === 'task' &&
                event.task.id === reply.taskId &&
                event.task.state === state,
            ),
          // An agent that goes on to its step limit takes most of the usual second on Postgres.
          { timeout: 5000 },
        )
        .toBe(true);
      await notifier.settled();
    };

    it('asks for approval, withdraws it once decided, then says the task finished', async () => {
      const { session, reply } = await ask();
      await settled(reply, 'waiting');
      const approval = await pending(session);
      const agent = await agents.get(TENANT, session.agentId);
      const title = `${agent?.name} · ${session.title}`;
      await expect.poll(posted).toEqual([
        {
          event: 'notify',
          id: `approval:${approval.id}`,
          type: 'approval',
          urgency: 'time-sensitive',
          sessionId: session.id,
          focusId: approval.id,
          title,
          body: 'Send a note to sam',
          sound: false,
          quiet: false,
        },
      ]);

      await approvals.decide(TENANT, approval.id, { decision: 'approve' });
      await settled(reply, 'done');
      await expect.poll(() => posted().length).toBe(2);
      expect(notices).toContainEqual({ event: 'withdraw', id: `approval:${approval.id}` });
      expect(posted()[1]).toEqual({
        event: 'notify',
        id: `chat:${session.id}`,
        type: 'finished',
        urgency: 'normal',
        sessionId: session.id,
        focusId: (await lastReply(session)).id,
        title,
        body: (await lastReply(session)).content,
        sound: false,
        quiet: false,
      });
    });

    it('turns on a type added since the user last saved their choices', async () => {
      const savedBefore = {
        desktop: true,
        sound: true,
        types: { approval: true, error: false, finished: true },
      };
      await harness.db.kysely
        .insertInto('settings')
        .values({
          tenant_id: TENANT,
          key: 'notifications',
          value: JSON.stringify(savedBefore),
          updated_at: 1,
        })
        .execute();
      expect(await notifier.settings(TENANT)).toEqual({
        ...savedBefore,
        types: { ...savedBefore.types, scheduled: true },
      });
    });

    it('sends nothing for a type the user turned off, or with Mac notifications off', async () => {
      expect(await notifier.settings(TENANT)).toEqual(DEFAULT_NOTIFICATION_SETTINGS);
      const finishedOff = {
        ...DEFAULT_NOTIFICATION_SETTINGS,
        types: { ...DEFAULT_NOTIFICATION_SETTINGS.types, finished: false },
      };
      await notifier.setSettings(TENANT, finishedOff);
      expect(await notifier.settings(TENANT)).toEqual(finishedOff);
      const first = await ask();
      await settled(first.reply, 'waiting');
      await approvals.decide(TENANT, (await pending(first.session)).id, { decision: 'approve' });
      await handled(first.reply, 'done');
      expect(posted().map((notice) => notice.type)).toEqual(['approval']);

      await notifier.setSettings(TENANT, { ...DEFAULT_NOTIFICATION_SETTINGS, desktop: false });
      const second = await ask();
      await handled(second.reply, 'waiting');
      expect(posted()).toHaveLength(1);
    });

    it('tells the phones whatever the switches for this Mac say', async () => {
      const forPhones: DesktopNotice[] = [];
      notifier.startPhones(TENANT, async (notice) => void forPhones.push(notice));
      await notifier.setSettings(TENANT, { ...DEFAULT_NOTIFICATION_SETTINGS, desktop: false });
      const { reply } = await ask();
      await handled(reply, 'waiting');
      expect(posted()).toEqual([]);
      const told = forPhones.flatMap((each) => (each.event === 'notify' ? [each.type] : []));
      expect(told).toEqual(['approval']);
    });

    it('withdraws a pending approval when its task is stopped', async () => {
      const { session, reply } = await ask();
      await settled(reply, 'waiting');
      const approval = await pending(session);
      if (!reply.taskId) throw new Error('no task');
      await harness.runner.kill(TENANT, reply.taskId);
      await handled(reply, 'discarded');
      expect(notices).toContainEqual({ event: 'withdraw', id: `approval:${approval.id}` });
    });

    it('carries out an approved action even when the reply then fails, then reports the error', async () => {
      model = noteModel({ keyRevoked: true });
      const { session, reply } = await ask();
      await settled(reply, 'waiting');
      // No Retry while the approval is open: retrying would discard it.
      expect((await chat.getMessage(TENANT, reply.id))?.status).toBe('complete');
      await approvals.decide(TENANT, (await pending(session)).id, { decision: 'approve' });
      await handled(reply, 'failed');
      expect(sent).toEqual([{ to: 'sam', text: 'hello' }]);
      expect((await lastReply(session)).status).toBe('failed');
      expect(posted().at(-1)).toMatchObject({
        id: `task:${reply.taskId}`,
        type: 'error',
        body: expect.stringContaining('rejected the API key'),
      });
    });

    it("reports an agent's question in a chat as needing the user, not as finished", async () => {
      model = restlessModel();
      const { reply } = await ask();
      await handled(reply, 'done');
      expect(posted()).toMatchObject([
        { id: `task:${reply.taskId}`, type: 'approval', urgency: 'time-sensitive' },
      ]);
      expect((await chat.getMessage(TENANT, reply.id))?.content).toContain('Continue, or change');
    });

    it('keeps a chat title cut mid-emoji decodable', async () => {
      const { session, reply } = await ask();
      await settled(reply, 'waiting');
      const stored = reply.taskId ? await harness.tasks.get(TENANT, reply.taskId) : undefined;
      if (!stored) throw new Error('no task');
      const halfEmoji = 'Plan 😀'.slice(0, 6);
      await harness.db.kysely
        .updateTable('sessions')
        .set({ title: halfEmoji })
        .where('id', '=', session.id)
        .execute();
      harness.events.emit({
        tenantId: TENANT,
        event: { type: 'task', task: { ...toTaskDto(stored), state: 'done' } },
      });
      await notifier.settled();
      const title = posted().at(-1)?.title;
      expect(title?.isWellFormed()).toBe(true);
      expect(title).toContain('Plan');
    });

    it('posts a question once however often its task is published, and an error stop as an error', async () => {
      const { reply } = await ask();
      await settled(reply, 'waiting');
      const stored = reply.taskId ? await harness.tasks.get(TENANT, reply.taskId) : undefined;
      if (!stored) throw new Error('no task');
      const publish = (change: Partial<Task>) =>
        harness.events.emit({
          tenantId: TENANT,
          event: { type: 'task', task: { ...toTaskDto(stored), ...change } },
        });
      const stopped = {
        state: 'waiting',
        waitingFor: {
          kind: 'user',
          question: 'Stopped after an error. Retry or stop?',
          error: true,
        },
      } as const;
      // Pause and retry publish the waiting task again, unchanged.
      publish(stopped);
      publish(stopped);
      await notifier.settled();
      const question = `question:${stored.id}`;
      expect(posted().filter((notice) => notice.id === question)).toMatchObject([
        { type: 'error', body: 'Stopped after an error. Retry or stop?' },
      ]);
      // After a restart the engine has forgotten what it posted: it withdraws anyway.
      const restarted = new Notifier({
        db: harness.db,
        clock: systemClock,
        events: harness.events,
        agents,
        chat,
        approvals,
      });
      const afterRestart: DesktopNotice[] = [];
      restarted.start(TENANT, (notice) => afterRestart.push(notice));
      publish({ state: 'running', waitingFor: null });
      await restarted.settled();
      expect(afterRestart).toContainEqual({ event: 'withdraw', id: question });
    });
  });
});
