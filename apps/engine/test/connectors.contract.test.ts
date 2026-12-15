import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { Message } from '@dotkin/protocol';
import { simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentStore } from '../src/agents/agent-store.js';
import { loadRoles } from '../src/agents/roles.js';
import { ChatStore } from '../src/chat/chat-store.js';
import { CHAT_TASK, ChatService, chatHandlers } from '../src/chat/chat-task.js';
import { ToolGrants } from '../src/cli-agents/tool-grants.js';
import { systemClock } from '../src/clock.js';
import { ComposioError } from '../src/connectors/composio.js';
import { Connectors } from '../src/connectors/connectors.js';
import { InboxStore } from '../src/inbox/inbox-store.js';
import type { ResolvedModel } from '../src/models/model-store.js';
import { memoryKeychain } from '../src/secrets/keychain.js';
import { Vault } from '../src/secrets/vault.js';
import type { StageHandlers } from '../src/tasks/runner.js';
import { type ToolCatalog, toolCatalog } from '../src/tools/catalog.js';
import { WorkspaceFiles } from '../src/workspaces/files.js';
import { DATABASE_KINDS, freshDatabase } from './databases.js';
import { COMPOSIO_KEY, COMPOSIO_URL, fakeComposio, fakeMcpServer } from './fake-connectors.js';
import { createHarness, type Harness } from './harness.js';

const ROLES_DIR = fileURLToPath(new URL('../../../roles', import.meta.url));
const FAKE_MCP = fileURLToPath(new URL('./fixtures/fake-mcp.mjs', import.meta.url));
const TENANT = 'tenant';
const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 5, text: 5, reasoning: undefined },
};
const finish = (unified: 'stop' | 'tool-calls') => ({
  type: 'finish' as const,
  finishReason: { unified, raw: undefined },
  usage,
});

/** Reads mail and sends one in its first turn, then answers. Records the tools it was offered. */
function mailModel(offered: string[][]) {
  return new MockLanguageModelV4({
    doStream: async ({ prompt, tools }) => {
      offered.push((tools ?? []).map((tool) => tool.name));
      if (prompt.some((message) => message.role === 'tool')) {
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-start' as const, id: 't' },
              { type: 'text-delta' as const, id: 't', delta: 'Done.' },
              { type: 'text-end' as const, id: 't' },
              finish('stop'),
            ],
          }),
        };
      }
      return {
        stream: simulateReadableStream({
          chunks: [
            {
              type: 'tool-call' as const,
              toolCallId: 'read',
              toolName: 'GMAIL_FETCH_EMAILS',
              input: '{"query":"from:sam"}',
            },
            {
              type: 'tool-call' as const,
              toolCallId: 'send',
              toolName: 'GMAIL_SEND_EMAIL',
              input: '{"recipient_email":"sam@example.com","body":"hi"}',
            },
            finish('tool-calls'),
          ],
        }),
      };
    },
  });
}

describe.each(DATABASE_KINDS)('connectors (%s)', (kind) => {
  let harness: Harness;
  let agents: AgentStore;
  let inbox: InboxStore;
  let service: ChatService;
  let connectors: Connectors;
  let tools: ToolCatalog;
  let composio: ReturnType<typeof fakeComposio>;
  let offered: string[][];

  beforeEach(async () => {
    composio = fakeComposio();
    offered = [];
    const model = mailModel(offered);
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
    const vault = new Vault(harness.db, memoryKeychain(), 'test', systemClock);
    connectors = new Connectors({
      db: harness.db,
      vault,
      clock: systemClock,
      composioUrl: COMPOSIO_URL,
      fetch: composio.fetch,
    });
    tools = toolCatalog([], (tenantId, keys) => connectors.toolsFor(tenantId, keys));
    const chat = new ChatStore(harness.db, systemClock, harness.events);
    agents = new AgentStore(harness.db, systemClock, chat, () => loadRoles(ROLES_DIR));
    inbox = new InboxStore(harness.db, systemClock, harness.events, harness.tasks);
    const target = { alias: 'smart', kind: 'anthropic' as const, modelId: 'claude-haiku-5-5' };
    const deps = {
      db: harness.db,
      clock: systemClock,
      events: harness.events,
      tasks: harness.tasks,
      runner: harness.runner,
      chat,
      agents,
      models: {
        resolve: async (): Promise<ResolvedModel> => ({ ...target, model }),
        target: async () => target,
      },
      tools,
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
    await connectors.close();
    await harness.stop();
  });

  const connectGmail = async () => {
    await connectors.setComposioKey(TENANT, COMPOSIO_KEY);
    const started = await connectors.connect(TENANT, 'gmail');
    composio.state.accountStatus = 'ACTIVE';
    await connectors.refresh(TENANT);
    return started;
  };

  const askAgent = async (connectorKeys: string[]) => {
    const { session } = await agents.hire(TENANT, {
      name: 'Mail helper',
      jobDescription: 'Handles mail',
      access: { connectors: connectorKeys, tools: [] },
      skipShadow: true,
    });
    const { reply } = await service.send(TENANT, session.id, {
      content: 'Read Sam’s mail and say hi',
      attachments: [],
    });
    return reply;
  };

  const settled = (reply: Message, state: string) =>
    expect
      .poll(async () => (await harness.tasks.get(TENANT, reply.taskId ?? ''))?.state, {
        timeout: 5000,
      })
      .toBe(state);

  it('keeps the Composio key in the vault, never in plain text', async () => {
    await expect(connectors.setComposioKey(TENANT, 'ak_wrong_key_000')).rejects.toBeInstanceOf(
      ComposioError,
    );
    expect(await connectors.composioSetup(TENANT)).toEqual({ hasKey: false });
    await connectGmail();
    expect(await connectors.composioSetup(TENANT)).toEqual({ hasKey: true });
    const rows = await Promise.all(
      (['settings', 'secrets', 'connectors'] as const).map((table) =>
        harness.db.kysely.selectFrom(table).selectAll().execute(),
      ),
    );
    expect(JSON.stringify(rows)).not.toContain(COMPOSIO_KEY);
    expect(composio.state.keys.at(-1)).toBe(COMPOSIO_KEY);
  });

  it('connects a toolkit through a sign-in link and declares its tools', async () => {
    await connectors.setComposioKey(TENANT, COMPOSIO_KEY);
    const started = await connectors.connect(TENANT, 'gmail');
    expect(started.redirectUrl).toBe('https://connect.composio.test/link/lt');
    expect(started.connector).toMatchObject({ key: 'gmail', name: 'Gmail', status: 'pending' });
    const activated: string[] = [];
    connectors.onActive = async (_tenantId, key) => {
      activated.push(key);
    };
    expect((await connectors.refresh(TENANT))[0]?.status).toBe('pending');
    expect(activated).toEqual([]);

    composio.state.accountStatus = 'ACTIVE';
    const [gmail] = await connectors.refresh(TENANT);
    expect(gmail?.status).toBe('active');
    expect(activated).toEqual(['gmail']);
    await connectors.refresh(TENANT);
    expect(activated).toEqual(['gmail']);
    expect(
      gmail?.permissions.tools.map((tool) => [tool.name, tool.changes, tool.actionType]),
    ).toEqual([
      ['GMAIL_FETCH_EMAILS', false, null],
      ['GMAIL_SEND_EMAIL', true, 'email.send'],
    ]);
    expect(gmail?.permissions.scopes).toHaveLength(2);
    await expect(connectors.connect(TENANT, 'gmail')).rejects.toThrow('already connected');
  });

  it('offers connector tools only to agents granted the connector', async () => {
    await connectGmail();
    const names = async (connectorKeys: string[]) =>
      (await tools({ tenantId: TENANT, scope: { tools: [], connectors: connectorKeys } })).map(
        (tool) => tool.name,
      );
    expect(await names([])).toEqual([]);
    expect(await names(['gmail'])).toEqual(['GMAIL_FETCH_EMAILS', 'GMAIL_SEND_EMAIL']);

    const reply = await askAgent([]);
    await settled(reply, 'done');
    expect(offered[0]).toEqual([]);
    expect(composio.state.executed).toEqual([]);
  });

  it('runs read tools, and sends tools that change things through the release gate', async () => {
    await connectGmail();
    const reply = await askAgent(['gmail']);
    await settled(reply, 'waiting');
    expect(offered[0]).toEqual(['GMAIL_FETCH_EMAILS', 'GMAIL_SEND_EMAIL']);
    expect(composio.state.executed.map((call) => call.slug)).toEqual(['GMAIL_FETCH_EMAILS']);
    const [approval] = await inbox.list(TENANT, { status: 'pending' });
    expect(approval?.action).toMatchObject({ tool: 'GMAIL_SEND_EMAIL', actionType: 'email.send' });

    if (!approval) throw new Error('no approval');
    await inbox.decide(TENANT, approval.id, { decision: 'approve' });
    await settled(reply, 'done');
    const sent = composio.state.executed.at(-1);
    expect(composio.state.executed).toHaveLength(2);
    expect(sent?.slug).toBe('GMAIL_SEND_EMAIL');
    expect(sent?.body).toMatchObject({
      arguments: { recipient_email: 'sam@example.com', body: 'hi' },
      connected_account_id: 'ca_1',
      version: '20251201_00',
    });
  });

  it('adds an MCP server by URL, with its token in the vault', async () => {
    const server = await fakeMcpServer();
    try {
      const tracker = await connectors.addMcpServer(TENANT, {
        transport: 'http',
        name: 'Tracker',
        url: server.url,
        headers: { Authorization: 'Bearer tok-secret-123' },
      });
      expect(tracker.key).toBe(`mcp:${tracker.id}`);
      expect(tracker.permissions.tools.map((tool) => [tool.name, tool.actionType])).toEqual([
        ['tracker_lookup', null],
        ['tracker_create_ticket', 'tracker.create'],
      ]);
      const stored = await harness.db.kysely.selectFrom('connectors').selectAll().execute();
      expect(JSON.stringify(stored)).not.toContain('tok-secret-123');

      const [lookup, create] = await connectors.toolsFor(TENANT, [tracker.key]);
      expect(lookup?.external).toBeUndefined();
      expect(create?.external).toEqual({ actionType: 'tracker.create' });
      const context = {
        tenantId: TENANT,
        agentId: null,
        taskId: 'task',
        workspaceId: null,
        sessionId: null,
        signal: new AbortController().signal,
      };
      expect(await lookup?.run({ id: '42' }, context)).toEqual({ text: 'lookup: {"id":"42"}' });
      expect(server.seen.at(-1)?.authorization).toBe('Bearer tok-secret-123');

      await connectors.remove(TENANT, tracker.id);
      expect(await connectors.list(TENANT)).toEqual([]);
      expect(await harness.db.kysely.selectFrom('secrets').selectAll().execute()).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it('runs an MCP server by command, with its environment', async () => {
    const local = await connectors.addMcpServer(TENANT, {
      transport: 'stdio',
      name: 'Local',
      command: process.execPath,
      args: [FAKE_MCP],
      env: { GREETING: 'hello from env' },
    });
    const [greet] = await connectors.toolsFor(TENANT, [local.key]);
    expect(greet?.name).toBe('local_greet');
    const output = await greet?.run(
      {},
      {
        tenantId: TENANT,
        agentId: null,
        taskId: 'task',
        workspaceId: null,
        sessionId: null,
        signal: new AbortController().signal,
      },
    );
    expect(output).toEqual({ text: 'hello from env' });
  });
});
