import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type Approval,
  DEFAULT_NOTIFICATION_SETTINGS,
  type DesktopNotice,
  type Message,
  type ServerEvent,
  type Session,
  type Task,
} from '@tippi/protocol';
import { APICallError, simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { AgentStore } from '../src/agents/agent-store.js';
import { loadRoles } from '../src/agents/roles.js';
import { Approvals, approvalDecided } from '../src/chat/approvals.js';
import { ChatStore } from '../src/chat/chat-store.js';
import { CHAT_TASK, ChatService, chatHandlers } from '../src/chat/chat-task.js';
import { CodexInstall } from '../src/cli-agents/codex-install.js';
import { ToolGrants } from '../src/cli-agents/tool-grants.js';
import { systemClock } from '../src/clock.js';
import { Notifier } from '../src/notifications/notifier.js';
import type { StageHandlers } from '../src/tasks/runner.js';
import { toTaskDto } from '../src/tasks/task-store.js';
import { toolCatalog } from '../src/tools/catalog.js';
import { defineTool } from '../src/tools/tool.js';
import { WorkspaceFiles } from '../src/workspaces/files.js';
import { DATABASE_KINDS, freshDatabase } from './databases.js';
import { createHarness, type Harness } from './harness.js';
import { defaultModels, mockModels } from './test-models.js';

const ROLES_DIR = fileURLToPath(new URL('../../../roles', import.meta.url));
const TENANT = 'tenant';

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 5, text: 5, reasoning: undefined },
};

const toolCall = (toolName: string, input: string) => ({
  stream: simulateReadableStream({
    chunks: [
      { type: 'tool-call' as const, toolCallId: 'call-1', toolName, input },
      {
        type: 'finish' as const,
        finishReason: { unified: 'tool-calls' as const, raw: undefined },
        usage,
      },
    ],
  }),
});

/**
 * Calls `send_note` once, then answers in text after seeing the tool's result. With `keyRevoked`,
 * the provider rejects the key instead of answering.
 */
function noteModel({ keyRevoked = false } = {}) {
  return new MockLanguageModelV4({
    doStream: async ({ prompt }) => {
      const sawResult = prompt.some((message) => message.role === 'tool');
      if (sawResult && keyRevoked) {
        throw new APICallError({
          message: 'Invalid API key',
          url: 'https://provider.test',
          requestBodyValues: {},
          statusCode: 401,
        });
      }
      if (sawResult) {
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-start' as const, id: 't' },
              { type: 'text-delta' as const, id: 't', delta: 'Handled.' },
              { type: 'text-end' as const, id: 't' },
              {
                type: 'finish' as const,
                finishReason: { unified: 'stop' as const, raw: undefined },
                usage,
              },
            ],
          }),
        };
      }
      return toolCall('send_note', '{"to":"sam","text":"hello"}');
    },
  });
}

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
  let model: MockLanguageModelV4;

  beforeEach(async () => {
    sent = [];
    model = noteModel();
    const sendNote = defineTool({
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
    let handlers: StageHandlers | undefined;
    harness = await createHarness(
      await freshDatabase(kind),
      (taskKind) => (taskKind === CHAT_TASK ? handlers : undefined),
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
    const deps = {
      db: harness.db,
      clock: systemClock,
      events: harness.events,
      tasks: harness.tasks,
      runner: harness.runner,
      chat,
      agents,
      models: mockModels(() => model),
      tools: toolCatalog([sendNote]),
      grants: new ToolGrants(() => 'http://127.0.0.1:1'),
      codex: new CodexInstall(join(tmpdir(), 'tippi-codex')),
      home: tmpdir(),
      files: new WorkspaceFiles(harness.db, systemClock, tmpdir()),
      approvals,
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

  const ask = async () => {
    const { session } = await agents.hire(TENANT, { roleId: 'content-writer' });
    const { reply } = await service.send(TENANT, session.id, {
      content: 'Tell Sam hello',
      attachments: [],
    });
    return { session, reply };
  };

  const settled = async (reply: Message, state: string) =>
    expect
      .poll(async () => reply.taskId && (await harness.tasks.get(TENANT, reply.taskId))?.state, {
        timeout: 5000,
      })
      .toBe(state);

  const pending = async (session: Session): Promise<Approval> => {
    const [approval] = await approvals.ofSession(TENANT, session.id);
    if (approval?.status !== 'pending') throw new Error('no pending approval');
    return approval;
  };

  it('asks in the chat before acting, then acts exactly once', async () => {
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
    expect((await chat.getMessage(TENANT, reply.id))?.status).toBe('complete');

    await approvals.decide(TENANT, approval.id, { decision: 'approve' });
    await settled(reply, 'done');
    expect(sent).toEqual([{ to: 'sam', text: 'hello' }]);
    expect((await approvals.get(TENANT, approval.id))?.status).toBe('done');
    const messages = await chat.listMessages(TENANT, session.id);
    expect(messages.at(-1)?.content).toBe('Done: Send a note to sam');
  });

  it('never acts on a declined action, and says so', async () => {
    const { session, reply } = await ask();
    await settled(reply, 'waiting');
    const approval = await pending(session);
    await approvals.decide(TENANT, approval.id, { decision: 'decline' });
    await settled(reply, 'done');
    expect(sent).toEqual([]);
    const messages = await chat.listMessages(TENANT, session.id);
    expect(messages.at(-1)?.content).toContain('you declined it');
    await expect(approvals.decide(TENANT, approval.id, { decision: 'approve' })).rejects.toThrow(
      'Already decided',
    );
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
        focusId: reply.id,
        title,
        body: (await chat.getMessage(TENANT, reply.id))?.content,
        sound: false,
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
      expect((await chat.getMessage(TENANT, reply.id))?.status).toBe('failed');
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
