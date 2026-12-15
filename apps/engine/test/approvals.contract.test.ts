import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { Authority, InboxItem, Message, Session } from '@dotkin/protocol';
import { simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { AgentStore } from '../src/agents/agent-store.js';
import { loadRoles } from '../src/agents/roles.js';
import { ChatStore } from '../src/chat/chat-store.js';
import { CHAT_TASK, ChatService, chatHandlers } from '../src/chat/chat-task.js';
import { ToolGrants } from '../src/cli-agents/tool-grants.js';
import { systemClock } from '../src/clock.js';
import { InboxStore } from '../src/inbox/inbox-store.js';
import type { ResolvedModel } from '../src/models/model-store.js';
import type { StageHandlers } from '../src/tasks/runner.js';
import { toolCatalog } from '../src/tools/catalog.js';
import { defineTool } from '../src/tools/tool.js';
import { WorkspaceFiles } from '../src/workspaces/files.js';
import { DATABASE_KINDS, freshDatabase } from './databases.js';
import { createHarness, type Harness } from './harness.js';

const ROLES_DIR = fileURLToPath(new URL('../../../roles', import.meta.url));
const TENANT = 'tenant';

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 5, text: 5, reasoning: undefined },
};

/** Calls `send_note` once, then answers in text after seeing the tool's result. */
function noteModel() {
  return new MockLanguageModelV4({
    doStream: async ({ prompt }) => {
      const sawResult = prompt.some((message) => message.role === 'tool');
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
      return {
        stream: simulateReadableStream({
          chunks: [
            {
              type: 'tool-call' as const,
              toolCallId: 'call-1',
              toolName: 'send_note',
              input: '{"to":"sam","text":"hello"}',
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

describe.each(DATABASE_KINDS)('release gate (%s)', (kind) => {
  let harness: Harness;
  let agents: AgentStore;
  let chat: ChatStore;
  let inbox: InboxStore;
  let service: ChatService;
  let sent: { to: string; text: string }[];

  beforeEach(async () => {
    sent = [];
    const model = noteModel();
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
      {
        approval: async (tx, task, reason) =>
          reason.kind === 'approval' &&
          (await inbox.get(task.tenantId, reason.approvalId, tx))?.status !== 'pending',
      },
    );
    chat = new ChatStore(harness.db, systemClock, harness.events);
    agents = new AgentStore(harness.db, systemClock, chat, () => loadRoles(ROLES_DIR));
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
      tools: toolCatalog([sendNote]),
      grants: new ToolGrants(() => 'http://127.0.0.1:1'),
      home: tmpdir(),
      files: new WorkspaceFiles(harness.db, systemClock, tmpdir()),
      inbox,
    };
    handlers = chatHandlers(deps);
    service = new ChatService(deps);
    harness.start();
  });

  afterEach(async () => {
    await harness.stop();
  });

  const hire = (authority: Authority, skipShadow = true) =>
    agents.hire(TENANT, { roleId: 'writer', authority, skipShadow });

  const ask = async (session: Session) => {
    const { reply } = await service.send(TENANT, session.id, {
      content: 'Tell Sam hello',
      attachments: [],
    });
    return reply;
  };

  const taskState = async (reply: Message) => {
    if (!reply.taskId) throw new Error('reply without a task');
    return (await harness.tasks.get(TENANT, reply.taskId))?.state;
  };

  const settled = async (reply: Message, state: string) =>
    expect.poll(() => taskState(reply), { timeout: 5000 }).toBe(state);

  const items = (status?: InboxItem['status']) => inbox.list(TENANT, { status });

  it('asks before acting, then does the approved version exactly once', async () => {
    const { session } = await hire({});
    const reply = await ask(session);
    await settled(reply, 'waiting');
    expect(sent).toEqual([]);
    const [approval] = await items('pending');
    expect(approval?.kind).toBe('approval');
    expect(approval?.action?.input).toEqual({ to: 'sam', text: 'hello' });
    expect((await chat.getMessage(TENANT, reply.id))?.status).toBe('complete');

    if (!approval) throw new Error('no approval');
    await inbox.decide(TENANT, approval.id, {
      decision: 'approve',
      input: { to: 'sam', text: 'hello, edited' },
    });
    await settled(reply, 'done');
    expect(sent).toEqual([{ to: 'sam', text: 'hello, edited' }]);
    expect((await inbox.get(TENANT, approval.id))?.status).toBe('done');
    const messages = await chat.listMessages(TENANT, session.id);
    expect(messages.at(-1)?.content).toBe('Done: Send a note to sam');
  });

  it('never acts on a rejected action and says so', async () => {
    const { session } = await hire({});
    const reply = await ask(session);
    await settled(reply, 'waiting');
    const [approval] = await items('pending');
    if (!approval) throw new Error('no approval');
    await inbox.decide(TENANT, approval.id, { decision: 'reject', note: 'not now' });
    await settled(reply, 'done');
    expect(sent).toEqual([]);
    const messages = await chat.listMessages(TENANT, session.id);
    expect(messages.at(-1)?.content).toContain('you rejected it');
    await expect(inbox.decide(TENANT, approval.id, { decision: 'approve' })).rejects.toThrow(
      'Already decided',
    );
  });

  it('only reports what it would have done during the shadow week', async () => {
    const { session } = await hire({ 'note.send': 'do-quietly' }, false);
    const reply = await ask(session);
    await settled(reply, 'done');
    expect(sent).toEqual([]);
    const [shadow] = await items();
    expect(shadow?.kind).toBe('shadow');
    expect(shadow?.title).toBe('Would have: Send a note to sam');
  });

  it('follows the ladder: suggest never acts, do-then-tell acts and reports, do-quietly acts', async () => {
    const suggest = await hire({ 'note.send': 'suggest' });
    await settled(await ask(suggest.session), 'done');
    expect(sent).toEqual([]);
    expect(await items()).toEqual([]);

    const tell = await hire({ 'note.send': 'do-then-tell' });
    await settled(await ask(tell.session), 'done');
    expect(sent).toHaveLength(1);
    expect((await items()).map((item) => item.kind)).toEqual(['done']);

    const quiet = await hire({ 'note.send': 'do-quietly' });
    await settled(await ask(quiet.session), 'done');
    expect(sent).toHaveLength(2);
    expect(await items()).toHaveLength(1);
  });
});
