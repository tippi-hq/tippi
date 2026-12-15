import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { Approval, Message, ServerEvent, Session } from '@dotkin/protocol';
import { simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { AgentStore } from '../src/agents/agent-store.js';
import { loadRoles } from '../src/agents/roles.js';
import { Approvals } from '../src/chat/approvals.js';
import { ChatStore } from '../src/chat/chat-store.js';
import { CHAT_TASK, ChatService, chatHandlers } from '../src/chat/chat-task.js';
import { ToolGrants } from '../src/cli-agents/tool-grants.js';
import { systemClock } from '../src/clock.js';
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

describe.each(DATABASE_KINDS)('approvals in chat (%s)', (kind) => {
  let harness: Harness;
  let agents: AgentStore;
  let chat: ChatStore;
  let approvals: Approvals;
  let events: ServerEvent[];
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
          (await approvals.get(task.tenantId, reason.approvalId, tx))?.status !== 'pending',
      },
    );
    chat = new ChatStore(harness.db, systemClock, harness.events);
    agents = new AgentStore(harness.db, systemClock, chat, () => loadRoles(ROLES_DIR));
    approvals = new Approvals(harness.db, systemClock, harness.events, harness.tasks);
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
    const { session } = await agents.hire(TENANT, { roleId: 'writer' });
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
});
