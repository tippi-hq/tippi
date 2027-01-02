import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { Message } from '@tippi/protocol';
import { simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentStore } from '../src/agents/agent-store.js';
import { loadRoles } from '../src/agents/roles.js';
import { Approvals, approvalDecided } from '../src/chat/approvals.js';
import { ChatStore } from '../src/chat/chat-store.js';
import { CHAT_TASK, ChatService, chatHandlers } from '../src/chat/chat-task.js';
import { ToolGrants } from '../src/cli-agents/tool-grants.js';
import { systemClock } from '../src/clock.js';
import { ComposioError } from '../src/connectors/composio.js';
import { accountNames, Connectors } from '../src/connectors/connectors.js';
import { freeLabel } from '../src/connectors/rows.js';
import { newId } from '../src/ids.js';
import { Artifacts } from '../src/projects/artifacts.js';
import { ProjectFiles } from '../src/projects/files.js';
import { ProjectStore } from '../src/projects/project-store.js';
import { type Keychain, memoryKeychain } from '../src/secrets/keychain.js';
import { Vault } from '../src/secrets/vault.js';
import type { StageHandlers } from '../src/tasks/runner.js';
import { type ToolCatalog, toolCatalog } from '../src/tools/catalog.js';
import { offlineCodex } from './codex-harness.js';
import { DATABASE_KINDS, freshDatabase } from './databases.js';
import {
  authConfig,
  COMPOSIO_KEY,
  COMPOSIO_URL,
  emptyRegistry,
  fakeComposio,
  fakeMcpServer,
} from './fake-connectors.js';
import { createHarness, type Harness } from './harness.js';
import { testProjects } from './projects-harness.js';
import { sandboxDeps } from './sandbox-harness.js';
import { defaultModels, mockModels } from './test-models.js';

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
  let approvals: Approvals;
  let service: ChatService;
  let connectors: Connectors;
  let keychain: Keychain;
  let projects: ProjectStore;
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
      { approval: approvalDecided(approvals) },
    );
    keychain = memoryKeychain();
    const vault = new Vault(harness.db, keychain, 'test', systemClock);
    projects = testProjects(harness.db, { clock: systemClock, events: harness.events });
    connectors = new Connectors({
      db: harness.db,
      projects,
      vault,
      clock: systemClock,
      composioUrl: COMPOSIO_URL,
      registry: emptyRegistry,
      signInReturnUrl: () => 'http://localhost:1/connectors/sign-in',
      fetch: composio.fetch,
    });
    tools = toolCatalog([], (tenantId, projectId, keys) =>
      connectors.toolsFor(tenantId, projectId, keys),
    );
    const chat = new ChatStore(harness.db, systemClock, harness.events);
    agents = new AgentStore(
      harness.db,
      systemClock,
      chat,
      projects,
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
      projects,
      models: mockModels(() => model),
      tools,
      grants: new ToolGrants(() => 'http://127.0.0.1:1'),
      codex: offlineCodex(),
      ...sandboxDeps(systemClock),
      namer: { name: async () => {}, stop: async () => {} },
      files: new ProjectFiles(tmpdir()),
      artifacts: new Artifacts(harness.db, systemClock, new ProjectFiles(tmpdir())),
      jobs: { get: async () => undefined },
      approvals,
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

  it('keeps the master key when the only secret is replaced, in case saving fails', async () => {
    await connectors.setComposioKey(TENANT, COMPOSIO_KEY);
    const masterKey = await keychain.get('test');
    const restarted = new Connectors({
      db: harness.db,
      projects,
      vault: new Vault(harness.db, keychain, 'test', systemClock),
      clock: systemClock,
      composioUrl: COMPOSIO_URL,
      registry: emptyRegistry,
      signInReturnUrl: () => 'http://localhost:1/connectors/sign-in',
      fetch: composio.fetch,
    });
    await restarted.setComposioKey(TENANT, COMPOSIO_KEY);
    expect(await keychain.get('test')).toBe(masterKey);
    expect(await harness.db.kysely.selectFrom('secrets').select('id').execute()).toHaveLength(1);
    await restarted.close();
  });

  it('connects a toolkit through a sign-in link and declares its tools', async () => {
    await connectors.setComposioKey(TENANT, COMPOSIO_KEY);
    const started = await connectors.connect(TENANT, 'gmail');
    expect(started.redirectUrl).toBe('https://connect.composio.test/link/lt');
    expect(started.connector).toMatchObject({ key: 'gmail', name: 'Gmail', status: 'pending' });
    expect((await connectors.refresh(TENANT))[0]?.status).toBe('pending');

    composio.state.accountStatus = 'ACTIVE';
    const [gmail] = await connectors.refresh(TENANT);
    expect(gmail?.status).toBe('active');
    expect(
      gmail?.permissions.tools.map((tool) => [tool.name, tool.changes, tool.actionType]),
    ).toEqual([
      ['GMAIL_FETCH_EMAILS', false, null],
      ['GMAIL_SEND_EMAIL', true, 'email.send'],
    ]);
    expect(gmail?.permissions.scopes).toHaveLength(2);
    // A second sign-in adds a second account of the app, with a label to tell them apart.
    const second = await connectors.connect(TENANT, 'gmail');
    expect(second.connector).toMatchObject({ key: 'gmail', label: 'Account 2' });
    expect(second.connector.id).not.toBe(gmail?.id);
  });

  describe('with auth configs in Composio', () => {
    const managed = authConfig('ac_managed', 'gmail', { is_composio_managed: true });
    const disabled = authConfig('ac_off', 'gmail', { status: 'DISABLED' });
    const managedOff = { ...managed, id: 'ac_managed_off', status: 'DISABLED' };
    const work = authConfig('ac_work', 'gmail', { name: 'Work' });
    const home = authConfig('ac_home', 'gmail', { name: 'Home' });

    beforeEach(() => connectors.setComposioKey(TENANT, COMPOSIO_KEY));

    it.each([
      ['the user’s only one, before a managed one', [managed, disabled, work], ['ac_work'], []],
      ['the managed one when it is the only one', [managedOff, managed], ['ac_managed'], []],
      ['a new managed one when that is disabled', [managedOff], ['ac_1'], ['gmail']],
      ['a new managed one when there is none', [], ['ac_1'], ['gmail']],
      ['a new managed one when the user’s is disabled', [disabled], ['ac_1'], ['gmail']],
      [
        'a new managed one when the only one is another app’s',
        [authConfig('ac_slack', 'slack')],
        ['ac_1'],
        ['gmail'],
      ],
    ])('signs in with %s', async (_, authConfigs, linked, created) => {
      composio.state.authConfigs = authConfigs;
      expect(await connectors.authConfigChoices(TENANT, 'gmail')).toEqual([]);
      await connectors.connect(TENANT, 'gmail');
      expect(composio.state).toMatchObject({ linked, created });
    });

    it('lets the user choose between several of their own', async () => {
      composio.state.authConfigs = [managed, work, disabled, home];
      expect(await connectors.authConfigChoices(TENANT, 'gmail')).toEqual([
        { id: 'ac_work', name: 'Work' },
        { id: 'ac_home', name: 'Home' },
      ]);
      await expect(connectors.connect(TENANT, 'gmail')).rejects.toThrow('to choose one');
      await connectors.connect(TENANT, 'gmail', { authConfigId: 'ac_home' });
      expect(composio.state).toMatchObject({ linked: ['ac_home'], created: [] });
    });

    it.each(['ac_off', 'ac_slack', 'ac_managed', 'ac_gone'])(
      'refuses %s, which isn’t one of the choices, and adds nothing',
      async (authConfigId) => {
        composio.state.authConfigs = [
          managed,
          work,
          disabled,
          home,
          authConfig('ac_slack', 'slack'),
        ];
        await expect(connectors.connect(TENANT, 'gmail', { authConfigId })).rejects.toThrow(
          'no longer enabled',
        );
        expect(composio.state).toMatchObject({ linked: [], created: [] });
        expect(await connectors.list(TENANT)).toEqual([]);
      },
    );

    it('offers apps that only the user’s own auth config can sign in to', async () => {
      const slugs = async (search?: string) =>
        (await connectors.toolkits(TENANT, search)).map((toolkit) => toolkit.slug);
      composio.state.authConfigs = [authConfig('ac_off', 'shopify', { status: 'DISABLED' })];
      expect(await slugs()).toEqual(['gmail']);
      composio.state.authConfigs = [
        authConfig('ac_shop', 'shopify'),
        authConfig('ac_acme', 'acme', { is_composio_managed: undefined, auth_scheme: 'API_KEY' }),
        authConfig('ac_dropped', 'dropped'),
        // tippi can't connect one with such a slug.
        authConfig('ac_odd', 'Odd.Own'),
        work,
      ];
      expect(await slugs()).toEqual(['gmail', 'shopify', 'acme']);
      expect(await slugs('shop')).toEqual(['shopify']);
      // Composio's search leaves it out, as it would one below the most used.
      expect(await slugs('Acm')).toEqual(['acme']);

      await connectors.connect(TENANT, 'acme');
      expect(composio.state).toMatchObject({ linked: ['ac_acme'], created: [] });
    });
  });

  it('offers connector tools only to agents granted the connector', async () => {
    await connectGmail();
    const names = async (connectorKeys: string[]) =>
      (
        await tools({
          tenantId: TENANT,
          projectId: await projects.defaultProject(TENANT),
          scope: { tools: [], connectors: connectorKeys },
        })
      ).map((tool) => tool.name);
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
    const [approval] = reply.sessionId ? await approvals.ofSession(TENANT, reply.sessionId) : [];
    expect(approval?.action).toMatchObject({ tool: 'GMAIL_SEND_EMAIL', actionType: 'email.send' });

    if (!approval) throw new Error('no approval');
    await approvals.decide(TENANT, approval.id, { decision: 'approve' });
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

  it('labels a new account with the first free name, so no two look alike', () => {
    expect(freeLabel([])).toBe('');
    expect(freeLabel([''])).toBe('Account 2');
    // The first account was disconnected; Account 2 is still there.
    expect(freeLabel(['Account 2'])).toBe('Account 3');
    expect(freeLabel(['', 'account 2', 'Work'])).toBe('Account 3');
  });

  it('names each account so no two are alike, whatever their labels', () => {
    expect(accountNames(['', 'Work'])).toEqual(['account 1', 'Work']);
    // The second account was labelled like the first's name: a call for either reaches it.
    expect(accountNames(['', 'Account 1'])).toEqual(['account 1', 'Account 1 (2)']);
    expect(accountNames(['Work', 'work', ''])).toEqual(['Work', 'work (2)', 'account 3']);
  });

  it('leaves a sign-in in progress to finish, and retries a stale one in place', async () => {
    await connectors.setComposioKey(TENANT, COMPOSIO_KEY);
    const first = await connectors.connect(TENANT, 'gmail');
    const second = await connectors.connect(TENANT, 'gmail');
    expect(second.connector.id).not.toBe(first.connector.id);

    await harness.db.kysely
      .updateTable('connectors')
      .set({ updated_at: Date.now() - 11 * 60_000 })
      .where('id', '=', first.connector.id)
      .execute();
    const third = await connectors.connect(TENANT, 'gmail');
    expect(third.connector.id).toBe(first.connector.id);
    expect(await connectors.list(TENANT)).toHaveLength(2);
    // The half-made account it replaced is deleted on Composio's side.
    expect(composio.state.deleted).toEqual(['ca_1']);
  });

  it('lets agents pick between two accounts of one app switched on in the project', async () => {
    const { connector: first } = await connectGmail();
    const projectId = await projects.defaultProject(TENANT);
    const row = await harness.db.kysely
      .selectFrom('connectors')
      .selectAll()
      .where('id', '=', first.id)
      .executeTakeFirstOrThrow();
    const second = {
      ...row,
      id: newId(),
      label: 'work',
      config: JSON.stringify({ toolkit: 'gmail', accountId: 'ca_2' }),
    };
    await harness.db.kysely.insertInto('connectors').values(second).execute();
    await harness.db.kysely
      .insertInto('project_connectors')
      .values({ tenant_id: TENANT, project_id: projectId, connector_id: second.id, created_at: 1 })
      .execute();
    expect(await connectors.setLabel(TENANT, first.id, 'Home')).toMatchObject({ label: 'Home' });
    await expect(connectors.setLabel(TENANT, first.id, 'WORK')).rejects.toThrow();

    const [fetch] = await connectors.toolsFor(TENANT, projectId, ['gmail']);
    expect(fetch?.inputSchema?.properties).toMatchObject({
      connector_account: { enum: ['Home', 'work'] },
    });
    const context = {
      tenantId: TENANT,
      agentId: null,
      taskId: 'task',
      projectId,
      sessionId: null,
      callId: 'call-1',
      signal: new AbortController().signal,
    };
    await expect(fetch?.run({ query: 'x' }, context)).rejects.toThrow('Say which Gmail account');
    await fetch?.run({ query: 'from:sam', connector_account: 'work' }, context);
    expect(composio.state.executed.at(-1)?.body).toMatchObject({
      arguments: { query: 'from:sam' },
      connected_account_id: 'ca_2',
    });
    expect(composio.state.executed.at(-1)?.body).not.toHaveProperty('arguments.connector_account');

    // Switched off in the project, an account's tools no longer offer it.
    await projects.update(TENANT, projectId, { connectorIds: [first.id] });
    const [only] = await connectors.toolsFor(TENANT, projectId, ['gmail']);
    expect(only?.inputSchema?.properties).not.toHaveProperty('connector_account');
  });

  it('offers at most 50 of an MCP server’s tools', async () => {
    const server = await fakeMcpServer();
    server.says.others = 60;
    try {
      const { permissions } = await connectors.addMcpServer(TENANT, {
        transport: 'http',
        name: 'Tracker',
        url: server.url,
      });
      expect(permissions.tools).toHaveLength(50);
    } finally {
      await server.close();
    }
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

      const [lookup, create] = await connectors.toolsFor(
        TENANT,
        await projects.defaultProject(TENANT),
        [tracker.key],
      );
      expect(lookup?.external).toBeUndefined();
      expect(create?.external).toEqual({ actionType: 'tracker.create' });
      const context = {
        tenantId: TENANT,
        agentId: null,
        taskId: 'task',
        projectId: null,
        sessionId: null,
        callId: 'call-1',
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
    const [greet] = await connectors.toolsFor(TENANT, await projects.defaultProject(TENANT), [
      local.key,
    ]);
    expect(greet?.name).toBe('local_greet');
    const output = await greet?.run(
      {},
      {
        tenantId: TENANT,
        agentId: null,
        taskId: 'task',
        projectId: null,
        sessionId: null,
        callId: 'call-1',
        signal: new AbortController().signal,
      },
    );
    expect(output).toEqual({ text: 'hello from env' });
  });
});
