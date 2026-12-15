import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { AttentionSettings, ServerEvent } from '@dotkin/protocol';
import { simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentStore } from '../src/agents/agent-store.js';
import { loadRoles } from '../src/agents/roles.js';
import { ChatStore } from '../src/chat/chat-store.js';
import { ToolGrants } from '../src/cli-agents/tool-grants.js';
import type { Clock } from '../src/clock.js';
import { transaction } from '../src/db/transaction.js';
import { InboxStore } from '../src/inbox/inbox-store.js';
import type { ResolvedModel } from '../src/models/model-store.js';
import { Attention, inQuietHours, lastDigestTime } from '../src/proactivity/attention.js';
import { GoalStore } from '../src/proactivity/goals.js';
import { proactivityTools } from '../src/proactivity/tools.js';
import {
  DISCOVER_TASK,
  discoverHandlers,
  discoverNewData,
  proactivityTick,
  startDiscovery,
  WATCH_TASK,
  type WatchDeps,
  watchHandlers,
} from '../src/proactivity/watch.js';
import type { StageHandlers } from '../src/tasks/runner.js';
import { toolCatalog } from '../src/tools/catalog.js';
import type { EngineTool, ToolContext } from '../src/tools/tool.js';
import { DATABASE_KINDS, freshDatabase } from './databases.js';
import { createHarness, type Harness } from './harness.js';

const ROLES_DIR = fileURLToPath(new URL('../../../roles', import.meta.url));
const TENANT = 'tenant';
const HOUR = 60 * 60 * 1000;

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 5, text: 5, reasoning: undefined },
};
const finish = (reason: 'stop' | 'tool-calls') =>
  ({ type: 'finish', finishReason: { unified: reason, raw: undefined }, usage }) as const;

/** Raises `findings` on its first call (each from two sources), then says it is done. */
function findingsModel(findings: number) {
  return new MockLanguageModelV4({
    doStream: async ({ prompt }) => {
      if (findings === 0 || prompt.some((message) => message.role === 'tool')) {
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-start', id: 't' },
              { type: 'text-delta', id: 't', delta: 'Done.' },
              { type: 'text-end', id: 't' },
              finish('stop'),
            ],
          }),
        };
      }
      const calls = Array.from({ length: findings }, (_, index) => ({
        type: 'tool-call' as const,
        toolCallId: `call-${index}`,
        toolName: 'raise_finding',
        input: JSON.stringify({
          key: `finding-${index}`,
          title: `Finding ${index}`,
          work: 'A drafted reply',
          relevant: 'Serves the goal',
          actionable: 'Send the draft',
          timely: 'Due today',
          new: 'First time seen',
          evidence: [
            { label: 'Invoice', source: 'Gmail' },
            { label: 'Ledger', source: 'Drive' },
          ],
        }),
      }));
      return { stream: simulateReadableStream({ chunks: [...calls, finish('tool-calls')] }) };
    },
  });
}

const attentionAt = (quietHours: AttentionSettings['quietHours']): AttentionSettings => ({
  timeZone: 'Europe/London',
  morningDigest: '08:00',
  eveningDigest: '18:00',
  quietHours,
});

describe('attention times', () => {
  const settings = attentionAt({ start: '21:00', end: '07:00' });

  it('knows quiet hours across midnight, in the user’s time zone', () => {
    expect(inQuietHours(settings, Date.parse('2026-07-01T22:30:00+01:00'))).toBe(true);
    expect(inQuietHours(settings, Date.parse('2026-07-01T06:59:00+01:00'))).toBe(true);
    expect(inQuietHours(settings, Date.parse('2026-07-01T07:00:00+01:00'))).toBe(false);
    expect(inQuietHours(attentionAt(null), Date.parse('2026-07-01T23:00:00Z'))).toBe(false);
  });

  it('finds the digest that is due', () => {
    const noon = Date.parse('2026-07-01T12:00:00+01:00');
    expect(lastDigestTime(settings, noon)).toEqual({
      at: Date.parse('2026-07-01T08:00:00+01:00'),
      which: 'morning',
    });
    const night = Date.parse('2026-07-01T23:00:00+01:00');
    expect(lastDigestTime(settings, night).which).toBe('evening');
  });
});

describe.each(DATABASE_KINDS)('proactivity (%s)', (kind) => {
  let harness: Harness;
  let agents: AgentStore;
  let inbox: InboxStore;
  let goals: GoalStore;
  let attention: Attention;
  let deps: WatchDeps;
  let selfTools: EngineTool[];
  let model: MockLanguageModelV4;
  let events: ServerEvent[];
  const clock: Clock & { at: number } = { at: 0, now: () => clock.at };

  beforeEach(async () => {
    clock.at = Date.now();
    model = findingsModel(0);
    const handlers = new Map<string, StageHandlers>();
    harness = await createHarness(await freshDatabase(kind), (taskKind) => handlers.get(taskKind));
    const chat = new ChatStore(harness.db, clock, harness.events);
    agents = new AgentStore(harness.db, clock, chat, () => loadRoles(ROLES_DIR));
    inbox = new InboxStore(harness.db, clock, harness.events, harness.tasks);
    goals = new GoalStore(harness.db, clock, inbox);
    attention = new Attention(harness.db, clock, harness.events, inbox);
    agents.onHired = async (tx, tenantId, agent, role) => {
      for (const text of role?.standingGoals ?? []) {
        await goals.propose(tx, { tenantId, agentId: agent.id, text, why: 'From the role' });
      }
    };
    selfTools = proactivityTools({ db: harness.db, clock, inbox, goals });
    deps = {
      db: harness.db,
      clock,
      tasks: harness.tasks,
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
      tools: toolCatalog(selfTools),
      grants: new ToolGrants(() => 'http://127.0.0.1:1'),
      home: tmpdir(),
      inbox,
      goals,
      attention,
    };
    handlers.set(WATCH_TASK, watchHandlers(deps));
    handlers.set(DISCOVER_TASK, discoverHandlers(deps));
    events = [];
    harness.events.subscribe(({ event }) => events.push(event));
    harness.start();
  });

  afterEach(async () => {
    await harness.stop();
  });

  const toolContext = (agentId: string): ToolContext => ({
    tenantId: TENANT,
    agentId,
    taskId: 'task',
    workspaceId: null,
    sessionId: null,
    signal: new AbortController().signal,
  });
  const tool = (name: string) => {
    const found = selfTools.find((each) => each.name === name);
    if (!found) throw new Error(`no ${name}`);
    return found;
  };

  it('proposes a role’s standing goals on hire; the user confirms or turns them down', async () => {
    const { agent } = await agents.hire(TENANT, { roleId: 'finance-watcher' });
    const proposals = (await inbox.list(TENANT)).filter((item) => item.kind === 'goal');
    expect(proposals).toHaveLength(3);
    const [first, second] = proposals;
    if (!first || !second) throw new Error('missing proposals');
    await inbox.decide(TENANT, first.id, { decision: 'approve' });
    await inbox.decide(TENANT, second.id, { decision: 'reject' });
    const list = await goals.list(TENANT, agent.id);
    expect(list.map((goal) => goal.status).sort()).toEqual(['active', 'proposed']);
  });

  it('lets an agent have at most three goal proposals waiting for the user', async () => {
    const { agent } = await agents.hire(TENANT, { roleId: 'finance-watcher' });
    const propose = (text: string) =>
      transaction(harness.db, (tx) =>
        goals.propose(tx, { tenantId: TENANT, agentId: agent.id, text, why: 'More' }),
      );
    expect(await propose('No bill is paid twice.')).toBe('duplicate');
    expect(await propose('Every receipt is filed within a week.')).toBe('too-many-waiting');

    const [first] = (await inbox.list(TENANT)).filter((item) => item.kind === 'goal');
    if (!first) throw new Error('no proposal');
    await inbox.decide(TENANT, first.id, { decision: 'approve' });
    expect(await propose('Every receipt is filed within a week.')).toMatchObject({
      status: 'proposed',
    });
  });

  it('refuses to raise the same finding twice, and withdraws one after a re-check', async () => {
    const { agent } = await agents.hire(TENANT, { roleId: 'writer' });
    const input = {
      key: 'invoice-1043-overdue',
      title: 'Invoice 1043 is overdue',
      work: 'Drafted a reminder',
      relevant: 'Serves the goal',
      actionable: 'Send it',
      timely: 'Due a week ago',
      new: 'First time',
      evidence: [{ label: 'Invoice 1043', source: 'Gmail' }],
      urgent: false,
    };
    expect(await tool('raise_finding').run(input, toolContext(agent.id))).toEqual({ raised: true });
    expect(await tool('raise_finding').run(input, toolContext(agent.id))).toMatchObject({
      raised: false,
    });
    const [finding] = await inbox.list(TENANT, { status: 'pending' });
    if (!finding) throw new Error('no finding');
    await tool('recheck_finding').run(
      { id: finding.id, stillTrue: false, note: 'Paid this morning' },
      toolContext(agent.id),
    );
    expect(await inbox.get(TENANT, finding.id)).toMatchObject({
      status: 'dismissed',
      note: 'Withdrawn after a re-check: Paid this morning',
    });
  });

  it('interrupts only for approvals and urgent items, never in quiet hours', async () => {
    const { agent } = await agents.hire(TENANT, { roleId: 'writer' });
    await attention.setSettings(TENANT, attentionAt(null));
    const raise = (key: string, urgent: boolean) =>
      tool('raise_finding').run(
        {
          key,
          title: key,
          work: 'w',
          relevant: 'rel',
          actionable: 'act',
          timely: 'now',
          new: 'new',
          evidence: [{ label: 'l', source: 's' }],
          urgent,
        },
        toolContext(agent.id),
      );
    await raise('calm-one', false);
    await raise('urgent-one', true);
    await expect.poll(() => events.filter((event) => event.type === 'notification').length).toBe(1);
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'notification', body: 'urgent-one' }),
    );

    await attention.setSettings(TENANT, attentionAt({ start: '00:00', end: '23:59' }));
    await raise('urgent-two', true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(events.filter((event) => event.type === 'notification')).toHaveLength(1);
  });

  it('posts a digest of fresh findings once a digest time has passed', async () => {
    const { agent } = await agents.hire(TENANT, { roleId: 'writer' });
    await attention.setSettings(TENANT, attentionAt(null));
    expect(await attention.digestIfDue(TENANT)).toBeUndefined();
    await tool('raise_finding').run(
      {
        key: 'stale-one',
        title: 'Stale one',
        work: 'w',
        relevant: 'rel',
        actionable: 'act',
        timely: 'now',
        new: 'new',
        evidence: [{ label: 'l', source: 's' }],
        urgent: false,
      },
      toolContext(agent.id),
    );
    clock.at += 19 * HOUR;
    await tool('raise_finding').run(
      {
        key: 'fresh-one',
        title: 'Fresh one',
        work: 'w',
        relevant: 'rel',
        actionable: 'act',
        timely: 'now',
        new: 'new',
        evidence: [{ label: 'l', source: 's' }],
        urgent: false,
      },
      toolContext(agent.id),
    );
    const digest = await attention.digestIfDue(TENANT);
    expect(digest?.body).toContain('Fresh one');
    expect(digest?.body).not.toContain('Stale one');
    expect(await attention.digestIfDue(TENANT)).toBeUndefined();
  });

  it('watches only agents with confirmed goals, one check at a time', async () => {
    const { agent } = await agents.hire(TENANT, { roleId: 'finance-watcher', skipShadow: true });
    await agents.hire(TENANT, { roleId: 'writer' });
    await proactivityTick(deps, TENANT);
    const watches = () =>
      harness.db.kysely.selectFrom('tasks').selectAll().where('kind', '=', WATCH_TASK).execute();
    expect(await watches()).toHaveLength(0);

    const [proposal] = (await inbox.list(TENANT)).filter((item) => item.kind === 'goal');
    if (!proposal) throw new Error('no proposal');
    await inbox.decide(TENANT, proposal.id, { decision: 'approve' });
    await proactivityTick(deps, TENANT);
    await proactivityTick(deps, TENANT);
    const started = await watches();
    expect(started).toHaveLength(1);
    expect(started[0]?.agent_id).toBe(agent.id);
    await expect.poll(async () => (await watches())[0]?.state, { timeout: 5000 }).toBe('done');
    const brief = JSON.stringify(model.doStreamCalls[0]?.prompt);
    expect(brief).toContain(proposal.title);

    await proactivityTick(deps, TENANT);
    expect(await watches()).toHaveLength(1);
    clock.at += 2 * HOUR;
    await proactivityTick(deps, TENANT);
    expect(await watches()).toHaveLength(2);
  });

  it('writes a discovery report of findings backed by two sources', async () => {
    model = findingsModel(3);
    const { agent } = await agents.hire(TENANT, { roleId: 'finance-watcher', skipShadow: true });
    const { id: taskId } = await transaction(harness.db, (tx) =>
      startDiscovery(harness.tasks, tx, TENANT, agent),
    );
    await expect
      .poll(async () => (await harness.tasks.get(TENANT, taskId))?.state, { timeout: 5000 })
      .toBe('done');
    const items = await inbox.list(TENANT, { taskId });
    expect(items.filter((item) => item.kind === 'finding')).toHaveLength(3);
    const report = items.find((item) => item.kind === 'digest');
    expect(report?.title).toBe('Discovery report');
    expect(report?.body.split('\n')).toHaveLength(3);
  });

  it('stops looking once a pass finds nothing new, and reports what there is', async () => {
    const discover = async (findings: number) => {
      model = findingsModel(findings);
      const { agent } = await agents.hire(TENANT, { roleId: 'writer', skipShadow: true });
      const { id } = await transaction(harness.db, (tx) =>
        startDiscovery(harness.tasks, tx, TENANT, agent),
      );
      await expect
        .poll(async () => (await harness.tasks.get(TENANT, id))?.state, { timeout: 5000 })
        .toBe('done');
      return inbox.list(TENANT, { taskId: id });
    };

    const empty = await discover(0);
    expect(model.doStreamCalls).toHaveLength(1);
    expect(empty).toEqual([
      expect.objectContaining({ title: 'Discovery report: nothing yet', body: 'Done.' }),
    ]);

    // The second pass repeats the first's finding, which is refused, so there is no third.
    const one = await discover(1);
    expect(model.doStreamCalls).toHaveLength(4);
    expect(one.find((item) => item.kind === 'digest')).toMatchObject({
      title: 'Discovery report',
      body: '- Finding 0',
    });
  });

  it('starts one discovery report when an agent is granted a connected connector', async () => {
    agents.onGranted = (tx, tenantId, agent, keys) =>
      discoverNewData(harness.tasks, tx, tenantId, agent, keys);
    const { agent } = await agents.hire(TENANT, {
      roleId: 'finance-watcher',
      skipShadow: true,
      access: { connectors: [], tools: ['memory'] },
    });
    const discoveries = () =>
      harness.db.kysely
        .selectFrom('tasks')
        .select('id')
        .where('kind', '=', DISCOVER_TASK)
        .execute();
    await agents.update(TENANT, agent.id, { access: { connectors: ['gmail'], tools: [] } });
    expect(await discoveries()).toHaveLength(0);

    await harness.db.kysely
      .insertInto('connectors')
      .values({
        id: 'connector-1',
        tenant_id: TENANT,
        kind: 'composio',
        key: 'notion',
        name: 'Notion',
        status: 'active',
        config: '{}',
        secret_id: null,
        permissions: '{"scopes":[],"tools":[]}',
        created_at: clock.now(),
        updated_at: clock.now(),
      })
      .execute();
    await agents.update(TENANT, agent.id, {
      access: { connectors: ['gmail', 'notion'], tools: [] },
    });
    await agents.update(TENANT, agent.id, { name: 'Fin' });
    expect(await discoveries()).toHaveLength(1);
  });
});
