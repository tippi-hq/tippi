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
import { CHAT_TASK, ChatService, chatHandlers } from '../src/chat/chat-task.js';
import { ReplyMessages } from '../src/chat/reply-messages.js';
import { CodexInstall } from '../src/cli-agents/codex-install.js';
import { ToolGrants } from '../src/cli-agents/tool-grants.js';
import { systemClock } from '../src/clock.js';
import { transaction } from '../src/db/transaction.js';
import { newId } from '../src/ids.js';
import { Notifier } from '../src/notifications/notifier.js';
import { readJournal } from '../src/tasks/journal.js';
import { releaseGate } from '../src/tasks/release-gate.js';
import type { StageHandlers } from '../src/tasks/runner.js';
import { createStageContext, EscalationError } from '../src/tasks/stage-context.js';
import { StepGate } from '../src/tasks/step-gate.js';
import { toTaskDto } from '../src/tasks/task-store.js';
import { toolCatalog } from '../src/tools/catalog.js';
import { toolContextOf } from '../src/tools/run-tool.js';
import { defineTool } from '../src/tools/tool.js';
import { WorkspaceFiles } from '../src/workspaces/files.js';
import { DATABASE_KINDS, freshDatabase } from './databases.js';
import { createHarness, type Harness } from './harness.js';
import { sandboxDeps } from './sandbox-harness.js';
import { defaultModels, mockModels } from './test-models.js';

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
  let events: ServerEvent[];
  let service: ChatService;
  let sent: { to: string; text: string }[];
  let ran: string[];
  let sendNote: ReturnType<typeof defineTool>;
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
    agents = new AgentStore(
      harness.db,
      systemClock,
      chat,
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
      models: mockModels(() => model, [], [CLAUDE_CODE.sourceId]),
      tools: toolCatalog([sendNote, ...ticketTools]),
      grants,
      codex: new CodexInstall(join(tmpdir(), 'tippi-codex')),
      ...sandboxDeps(systemClock),
      namer: { name: async () => {}, stop: async () => {} },
      files: new WorkspaceFiles(harness.db, systemClock, tmpdir()),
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

  const ask = async (content = 'Tell Sam hello') => {
    const { session } = await agents.hire(TENANT, { roleId: 'content-writer' });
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
    const retried = await service.retry(TENANT, (await lastReply(session)).id);
    await settled(retried, 'waiting');
    await approvals.decide(TENANT, (await pending(session)).id, { decision: 'approve' });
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

  it('carries on once every approval a turn asked for is decided', async () => {
    model = new MockLanguageModelV4({
      doStream: async ({ prompt }) => {
        const output = lastToolOutput(prompt);
        if (output) return answer(`Saw ${output}`);
        return {
          stream: simulateReadableStream({
            chunks: ['sam', 'kim'].map((to) => ({
              type: 'tool-call' as const,
              toolCallId: `call-${to}`,
              toolName: 'send_note',
              input: JSON.stringify({ to, text: 'hello' }),
            })),
          }),
        };
      },
    });
    const { session, reply } = await ask('Tell Sam and Kim hello');
    await settled(reply, 'waiting');
    const [first, second] = await approvals.ofSession(TENANT, session.id);
    if (!first || !second) throw new Error('expected two approvals');
    await approvals.decide(TENANT, first.id, { decision: 'approve' });
    await expect
      .poll(async () => reply.taskId && (await harness.tasks.get(TENANT, reply.taskId))?.waitingFor)
      .toEqual({ kind: 'approval', approvalId: second.id });
    expect(sent).toEqual([]);

    await approvals.decide(TENANT, second.id, { decision: 'decline' });
    await settled(reply, 'done');
    expect(sent).toEqual([{ to: 'sam', text: 'hello' }]);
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

  describe("a CLI agent's held call", () => {
    /** The release gate as a CLI agent's task gets it, with how often it moved on. */
    const holdGate = async (tool = sendNote) => {
      const { session } = await agents.hire(TENANT, { roleId: 'content-writer' });
      const task = await transaction(harness.db, (tx) =>
        harness.tasks.create(tx, {
          tenantId: TENANT,
          kind: HELD,
          goal: 'Tell Sam hello',
          doneWhen: 'Sent',
          trigger: { kind: 'user' },
          owner: 'user',
          scope: { tools: [], connectors: [] },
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
      const call = (signal = new AbortController().signal) =>
        release(tool, { to: 'sam', text: 'hello' }, 'Send a note to sam', {
          ...toolContextOf(context),
          signal,
        });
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

  describe('with Claude Code', () => {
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
    const askClaude = async (content: string) => {
      const { session } = await agents.hire(TENANT, {
        roleId: 'content-writer',
        models: [CLAUDE_CODE],
      });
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

    it('keeps the chat waiting until every call held side by side is decided', async () => {
      const { session, reply, task } = await askClaude('Send two notes');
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
      expect(sent).toHaveLength(2);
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
        .poll(() =>
          events.some(
            (event) =>
              event.type === 'task' && event.task.id === reply.taskId && event.task.state === state,
          ),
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
        },
      ]);

      await approvals.decide(TENANT, approval.id, { decision: 'approve' });
      await settled(reply, 'done');
      await expect.poll(() => posted().length).toBe(2);
      expect(notices).toContainEqual({ event: 'withdraw', id: `approval:${approval.id}` });
      expect(posted()[1]).toEqual({
        event: 'notify',
        id: `task:${reply.taskId}`,
        type: 'finished',
        urgency: 'normal',
        sessionId: session.id,
        focusId: (await lastReply(session)).id,
        title,
        body: (await lastReply(session)).content,
        sound: false,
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
