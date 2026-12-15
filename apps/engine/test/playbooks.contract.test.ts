import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { Authority } from '@dotkin/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { AgentStore } from '../src/agents/agent-store.js';
import { loadRoles } from '../src/agents/roles.js';
import { ChatStore } from '../src/chat/chat-store.js';
import { ToolGrants } from '../src/cli-agents/tool-grants.js';
import { systemClock } from '../src/clock.js';
import { InboxStore } from '../src/inbox/inbox-store.js';
import type { ResolvedModel } from '../src/models/model-store.js';
import { PlaybookStore } from '../src/playbooks/playbook-store.js';
import { Playbooks } from '../src/playbooks/playbooks.js';
import { PLAYBOOK_RUN_TASK, playbookRunHandlers } from '../src/playbooks/run-task.js';
import {
  PLAYBOOK_STEP_TASK,
  type PlaybookDeps,
  playbookStepHandlers,
} from '../src/playbooks/step-task.js';
import { Scheduler } from '../src/queue/scheduler.js';
import { LaneWorker } from '../src/queue/worker.js';
import type { StageHandlers } from '../src/tasks/runner.js';
import type { StoredTask } from '../src/tasks/task-store.js';
import { toolCatalog } from '../src/tools/catalog.js';
import { playbookTools } from '../src/tools/playbooks.js';
import { defineTool } from '../src/tools/tool.js';
import { DATABASE_KINDS, freshDatabase } from './databases.js';
import { createHarness, type Harness } from './harness.js';
import { stepModel } from './step-model.js';

const ROLES_DIR = fileURLToPath(new URL('../../../roles', import.meta.url));
const TENANT = 'tenant';
const MONDAY_9AM_LONDON = '0 9 * * 1';

describe.each(DATABASE_KINDS)('playbooks (%s)', (kind) => {
  let harness: Harness;
  let agents: AgentStore;
  let inbox: InboxStore;
  let playbooks: Playbooks;
  let scheduler: Scheduler;
  let clock: { time: number; now(): number };
  let mock: ReturnType<typeof stepModel>;
  let sent: string[];

  beforeEach(async () => {
    sent = [];
    mock = stepModel();
    clock = {
      time: Date.UTC(2026, 0, 1),
      now() {
        return this.time;
      },
    };
    const handlers = new Map<string, StageHandlers>();
    harness = await createHarness(await freshDatabase(kind), (taskKind) => handlers.get(taskKind), {
      approval: async (tx, task, reason) =>
        reason.kind === 'approval' &&
        (await inbox.get(task.tenantId, reason.approvalId, tx))?.status !== 'pending',
    });
    const chat = new ChatStore(harness.db, systemClock, harness.events);
    agents = new AgentStore(harness.db, systemClock, chat, () => loadRoles(ROLES_DIR));
    inbox = new InboxStore(harness.db, systemClock, harness.events, harness.tasks);
    scheduler = new Scheduler(harness.db, harness.queue, clock);
    const deps: PlaybookDeps = {
      db: harness.db,
      clock: systemClock,
      tasks: harness.tasks,
      agents,
      inbox,
      store: new PlaybookStore(harness.db, systemClock, scheduler),
      models: {
        resolve: async (_tenant: string, alias: string): Promise<ResolvedModel> => ({
          alias,
          kind: 'anthropic',
          modelId: 'claude-haiku-5-5',
          model: mock.model,
        }),
        target: async (_tenant: string, alias: string) => ({
          alias,
          kind: 'anthropic' as const,
          modelId: 'claude-haiku-5-5',
        }),
      },
      tools: toolCatalog([
        defineTool({
          name: 'send_note',
          group: 'web',
          description: 'Send a note',
          input: z.object({ text: z.string() }),
          label: () => 'Send a note',
          external: { actionType: 'note.send' },
          run: async ({ text }) => {
            sent.push(text);
            return { sent: true };
          },
        }),
      ]),
      grants: new ToolGrants(() => 'http://127.0.0.1:1'),
      home: tmpdir(),
    };
    handlers.set(PLAYBOOK_RUN_TASK, playbookRunHandlers(deps));
    handlers.set(PLAYBOOK_STEP_TASK, playbookStepHandlers(deps));
    playbooks = new Playbooks(deps);
    harness.start();
  });

  afterEach(async () => {
    await harness.stop();
  });

  const hire = async (authority: Authority = {}) =>
    (await agents.hire(TENANT, { roleId: 'writer', authority, skipShadow: true })).agent;

  const create = async (
    document: string,
    extra: Partial<Parameters<PlaybookStore['create']>[1]> = {},
  ) =>
    playbooks.store.create(TENANT, {
      agentId: (await hire()).id,
      title: 'Weekly summary',
      document,
      triggers: [],
      ...extra,
    });

  const settled = async (taskId: string, state: StoredTask['state']) => {
    await expect
      .poll(async () => (await harness.tasks.get(TENANT, taskId))?.state, { timeout: 8000 })
      .toBe(state);
  };

  const pendingApprovals = async () => {
    await expect
      .poll(async () => (await inbox.list(TENANT, { status: 'pending' })).length, {
        timeout: 8000,
      })
      .toBe(1);
    return inbox.list(TENANT, { status: 'pending' });
  };

  const steps = async (runId: string) =>
    (await harness.tasks.children(TENANT, runId)).map((child) => ({
      kind: child.kind,
      input: child.input,
      state: child.state,
    }));

  it('runs each step in order as a child task and keeps the run’s output (PB-2, PB-4)', async () => {
    const playbook = await create('Keep it short.\n\n1. Collect\n2. Summarise\n3. Wrap up');
    expect(playbook.steps).toHaveLength(3);
    const { task } = await playbooks.runNow(TENANT, playbook.id);
    expect(task.trigger).toEqual({ kind: 'user' });
    await settled(task.id, 'done');

    expect(await steps(task.id)).toEqual(
      [0, 1, 2].map((stepIndex) => ({
        kind: PLAYBOOK_STEP_TASK,
        input: { stepIndex },
        state: 'done',
      })),
    );
    expect(mock.stepsSeen).toEqual([1, 2, 3]);
    // Each step sees the playbook and what the earlier steps produced.
    expect(mock.prompts[1]).toContain('Keep it short.');
    expect(mock.prompts[1]).toContain('Did step 1.');

    const [run] = await playbooks.store.runs(TENANT, playbook.id);
    expect(run?.task.state).toBe('done');
    expect(run?.output).toBe(
      '### 1. Collect\n\nDid step 1.\n\n### 2. Summarise\n\nDid step 2.\n\n### 3. Wrap up\n\nDid step 3.',
    );
  });

  it('waits at a checkpoint until the user approves, and stops if they say no', async () => {
    const playbook = await create('1. Draft\n2. Checkpoint: check the draft\n3. Send');
    const approved = await playbooks.runNow(TENANT, playbook.id);
    const [checkpoint] = await pendingApprovals();
    expect(checkpoint).toMatchObject({ kind: 'approval', body: 'Did step 1.' });
    expect(await steps(approved.task.id)).toHaveLength(1);
    if (!checkpoint) throw new Error('no checkpoint');
    await inbox.decide(TENANT, checkpoint.id, { decision: 'approve' });
    await settled(approved.task.id, 'done');
    expect(await steps(approved.task.id)).toHaveLength(2);

    const rejected = await playbooks.runNow(TENANT, playbook.id);
    const [second] = await pendingApprovals();
    if (!second) throw new Error('no checkpoint');
    await inbox.decide(TENANT, second.id, { decision: 'reject', note: 'too long' });
    await settled(rejected.task.id, 'done');
    expect(await steps(rejected.task.id)).toHaveLength(1);
    const [latest] = await playbooks.store.runs(TENANT, playbook.id);
    expect(latest?.output).toContain('Stopped here: you said no (too long).');
  });

  it('still asks before a step acts on the outside world', async () => {
    mock.toolSteps = [1];
    const playbook = await create('1. Tell Sam the summary is ready');
    const { task } = await playbooks.runNow(TENANT, playbook.id);
    const [approval] = await pendingApprovals();
    expect(sent).toEqual([]);
    if (!approval) throw new Error('no approval');
    await inbox.decide(TENANT, approval.id, { decision: 'approve' });
    await settled(task.id, 'done');
    expect(sent).toEqual(['step 1']);
    const [run] = await playbooks.store.runs(TENANT, playbook.id);
    expect(run?.output).toContain('Done: Send a note');
  });

  it('starts only the switched-on playbooks whose event trigger matches (PB-3)', async () => {
    const gmail = { kind: 'event' as const, connector: 'gmail', event: 'email.received' };
    const matching = await create('1. Triage it', { triggers: [gmail] });
    await create('1. Ignore', { triggers: [{ ...gmail, event: 'email.sent' }] });
    await create('1. Off', { triggers: [gmail], enabled: false });

    const started = await playbooks.onConnectorEvent(TENANT, {
      connector: 'gmail',
      event: 'email.received',
      payload: { subject: 'Invoice 42' },
    });
    expect(started).toHaveLength(1);
    const [runId = ''] = started;
    await settled(runId, 'done');
    const [run] = await playbooks.store.runs(TENANT, matching.id);
    expect(run?.task.trigger).toEqual({ kind: 'event', ref: 'gmail:email.received' });
    expect(mock.prompts[0]).toContain('<event-data>\n{"subject":"Invoice 42"}');
  });

  it('runs a missed schedule once after a long gap (PB-5)', async () => {
    const playbook = await create('1. Summarise last week', {
      triggers: [{ kind: 'schedule', cron: MONDAY_9AM_LONDON, timeZone: 'Europe/London' }],
    });
    expect(playbook.nextRunAt).toBe(Date.UTC(2026, 0, 5, 9));

    // Three weeks with the engine off: one catch-up run, not three.
    clock.time = Date.UTC(2026, 0, 26, 12);
    expect(await scheduler.tick()).toBe(1);
    expect(await scheduler.tick()).toBe(0);
    const worker = new LaneWorker(
      'system',
      harness.db,
      harness.queue,
      systemClock,
      (job, context) => playbooks.onScheduledJob(job, context),
    );
    worker.start();
    try {
      await expect
        .poll(async () => (await playbooks.store.runs(TENANT, playbook.id)).length, {
          timeout: 8000,
        })
        .toBe(1);
    } finally {
      await worker.stop();
    }
    const [run] = await playbooks.store.runs(TENANT, playbook.id);
    expect(run?.task.trigger.kind).toBe('schedule');
    expect((await playbooks.store.get(TENANT, playbook.id))?.nextRunAt).toBe(
      Date.UTC(2026, 1, 2, 9),
    );

    // Switched off, it has no schedule left to fire.
    const off = await playbooks.store.update(TENANT, playbook.id, { enabled: false });
    expect(off.nextRunAt).toBeNull();
  });

  it('saves a playbook an agent wrote switched off, for the user to review (PB-1)', async () => {
    const agent = await hire();
    const [savePlaybook] = playbookTools(playbooks.store);
    if (!savePlaybook) throw new Error('no tool');
    const input = savePlaybook.input.parse({
      title: 'Weekly summary',
      document: '1. Collect\n2. Checkpoint: look it over\n3. Email it',
      triggers: [{ kind: 'schedule', cron: MONDAY_9AM_LONDON, timeZone: 'Europe/London' }],
    });
    const saved = await savePlaybook.run(input, {
      tenantId: TENANT,
      agentId: agent.id,
      taskId: 'task',
      workspaceId: null,
      sessionId: null,
      signal: new AbortController().signal,
    });
    expect(saved).toMatchObject({ saved: true, steps: 3 });
    const [playbook] = await playbooks.store.list(TENANT, { agentId: agent.id });
    expect(playbook).toMatchObject({ title: 'Weekly summary', enabled: false, nextRunAt: null });
  });

  it('refuses a schedule it cannot read, and a run for a paused agent', async () => {
    await expect(
      create('1. Go', { triggers: [{ kind: 'schedule', cron: '99 * * * *', timeZone: 'UTC' }] }),
    ).rejects.toThrow("Can't read the schedule");
    const playbook = await create('1. Go');
    await agents.update(TENANT, playbook.agentId, { status: 'paused' });
    await expect(playbooks.runNow(TENANT, playbook.id)).rejects.toThrow('paused');
  });
});
