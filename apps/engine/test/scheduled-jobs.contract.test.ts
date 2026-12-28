import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { DesktopNotice, Message, RunPart, ScheduleRule } from '@tippi/protocol';
import { DEFAULT_NOTIFICATION_SETTINGS } from '@tippi/protocol';
import { simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentStore } from '../src/agents/agent-store.js';
import { loadRoles } from '../src/agents/roles.js';
import { Approvals } from '../src/chat/approvals.js';
import { ChatStore } from '../src/chat/chat-store.js';
import { CHAT_TASK, type ChatDeps, ChatService, chatHandlers } from '../src/chat/chat-task.js';
import { deleteChat } from '../src/chat/delete-chat.js';
import { KeptAgents } from '../src/cli-agents/kept-agents.js';
import { ToolGrants } from '../src/cli-agents/tool-grants.js';
import { type Tx, transaction } from '../src/db/transaction.js';
import { Notifier } from '../src/notifications/notifier.js';
import { lockChat, recordAnswer } from '../src/permissions/chat-permissions.js';
import { setPermissionSettings } from '../src/permissions/modes.js';
import { Artifacts } from '../src/projects/artifacts.js';
import { ProjectFiles } from '../src/projects/files.js';
import { ProjectStore } from '../src/projects/project-store.js';
import { jobFromRow } from '../src/queue/job.js';
import { FIRE_JOB, fireKey, JobStore } from '../src/schedules/job-store.js';
import { powerNow } from '../src/schedules/power.js';
import { atLocal, localDateTime } from '../src/schedules/rule.js';
import { runHandlers } from '../src/schedules/run-task.js';
import {
  LATE_AFTER_MS,
  RETRY_AFTER_MS,
  RETRY_JOB,
  Runs,
  SCHEDULED_RUN,
} from '../src/schedules/runs.js';
import { Scheduler } from '../src/schedules/scheduler.js';
import { scheduleTools } from '../src/schedules/tools.js';
import type { TaskHandlers } from '../src/tasks/runner.js';
import { isFinal } from '../src/tasks/task-store.js';
import { setTeamSettings } from '../src/team/settings.js';
import { toolCatalog } from '../src/tools/catalog.js';
import { offlineCodex } from './codex-harness.js';
import { DATABASE_KINDS, freshDatabase } from './databases.js';
import { createHarness, type Harness } from './harness.js';
import { testProjects } from './projects-harness.js';
import { sandboxDeps } from './sandbox-harness.js';
import { defaultModels, mockModels } from './test-models.js';

const ROLES_DIR = fileURLToPath(new URL('../../../roles', import.meta.url));
const TENANT = 'tenant';
const ZONE = 'Europe/London';
const HOUR = 3_600_000;

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 5, text: 5, reasoning: undefined },
};
const finish = (reason: 'stop' | 'tool-calls') => ({
  type: 'finish' as const,
  finishReason: { unified: reason, raw: undefined },
  usage,
});
const call = (toolName: string, input: unknown) =>
  simulateReadableStream({
    chunks: [
      {
        type: 'tool-call' as const,
        toolCallId: 'call-1',
        toolName,
        input: JSON.stringify(input),
      },
      finish('tool-calls'),
    ],
  });
const text = (delta: string) =>
  simulateReadableStream({
    chunks: [
      { type: 'text-start' as const, id: 't' },
      { type: 'text-delta' as const, id: 't', delta },
      { type: 'text-end' as const, id: 't' },
      finish('stop'),
    ],
  });

/** A clock tests move forward, so due runs and retries come at once. */
function movableClock() {
  let offset = 0;
  return { now: () => Date.now() + offset, advance: (ms: number) => (offset += ms) };
}

type ModelPrompt = Parameters<MockLanguageModelV4['doStream']>[0]['prompt'];

interface ModelState {
  mode: 'ok' | 'broken' | 'hang';
  schedule: unknown;
  /** What a run posts, instead of "Done.". */
  says?: string;
  /** A run says that it found nothing new before it posts. */
  nothingNew?: boolean;
  /** Runs before each model call, as a tool would have between calls. */
  beforeCall?: () => Promise<void>;
  /** What each model call was sent, when a test reads it. */
  prompts?: ModelPrompt[];
}

/** Writes "Done." for a run; sets up the job in `schedule` when asked in chat; can fail or hang. */
function jobModel(state: ModelState) {
  return new MockLanguageModelV4({
    doStream: async ({ prompt, abortSignal }) => {
      await state.beforeCall?.();
      state.prompts?.push(prompt);
      if (state.mode === 'broken') throw new Error('Provider unavailable');
      if (state.mode === 'hang') {
        return {
          stream: new ReadableStream({
            start(controller) {
              // Stopped before the call, as a real provider's fetch would notice.
              if (abortSignal?.aborted) controller.error(abortSignal.reason);
              abortSignal?.addEventListener('abort', () => controller.error(abortSignal.reason));
            },
          }),
        };
      }
      const all = JSON.stringify(prompt);
      if (all.includes('Scheduled run of the job')) {
        if (state.nothingNew && prompt.at(-1)?.role !== 'tool') {
          return { stream: call('nothing_new', {}) };
        }
        return { stream: text(state.says ?? 'Done.') };
      }
      if (prompt.some((message) => message.role === 'tool')) return { stream: text('Set up.') };
      return { stream: call('schedule_job', state.schedule) };
    },
  });
}

describe.each(DATABASE_KINDS)('scheduled jobs (%s)', (kind) => {
  let harness: Harness;
  let agents: AgentStore;
  let projects: ProjectStore;
  let chat: ChatStore;
  let jobs: JobStore;
  let scheduler: Scheduler;
  let runs: Runs;
  let service: ChatService;
  let serviceDeps: ChatDeps;
  let approvals: Approvals;
  let clock: ReturnType<typeof movableClock>;
  const state: ModelState = { mode: 'ok', schedule: {} };
  /** Chats whose snapshots were deleted. */
  const forgotten: string[] = [];

  beforeEach(async () => {
    state.mode = 'ok';
    state.schedule = {};
    state.beforeCall = undefined;
    state.prompts = undefined;
    state.says = undefined;
    state.nothingNew = undefined;
    clock = movableClock();
    const handlers = new Map<string, TaskHandlers>();
    let fire: Runs['fire'] | undefined;
    let retry: Runs['retry'] | undefined;
    harness = await createHarness(
      await freshDatabase(kind),
      (taskKind) => handlers.get(taskKind),
      {},
      {
        clock,
        system: async (job, context) => {
          if (job.kind === FIRE_JOB) await fire?.(job, context);
          if (job.kind === RETRY_JOB) await retry?.(job, context);
        },
      },
    );
    const { db, events, queue, tasks, runner } = harness;
    chat = new ChatStore(db, clock, events);
    projects = testProjects(db, { clock, events });
    agents = new AgentStore(db, clock, chat, projects, () => loadRoles(ROLES_DIR), defaultModels);
    jobs = new JobStore({ db, clock, queue, events, zone: () => ZONE });
    runs = new Runs({ db, clock, queue, tasks, chat, agents, jobs, projects });
    approvals = new Approvals(db, clock, events, tasks);
    scheduler = new Scheduler({ db, clock, agents, projects, jobs, runs });
    ({ fire, retry } = runs);
    const model = jobModel(state);
    const deps = {
      db,
      clock,
      events,
      tasks,
      runner,
      chat,
      agents,
      projects,
      models: mockModels(() => model),
      tools: toolCatalog(
        scheduleTools({ db, clock, jobs, scheduler, chat, agents, projects, tasks }),
      ),
      grants: new ToolGrants(() => 'http://127.0.0.1:1'),
      codex: offlineCodex(),
      ...sandboxDeps(clock),
      namer: { name: async () => {}, stop: async () => {} },
      files: new ProjectFiles(tmpdir()),
      artifacts: new Artifacts(harness.db, clock, new ProjectFiles(tmpdir())),
      approvals,
      jobs,
    };
    handlers.set(CHAT_TASK, chatHandlers(deps));
    handlers.set(SCHEDULED_RUN, runHandlers({ ...deps, runs }));
    serviceDeps = deps;
    service = new ChatService(deps);
    harness.start();
  });

  afterEach(async () => {
    await harness.stop();
  });

  const hire = async (access?: { tools: string[]; connectors: string[] }) =>
    agents.hire(TENANT, { roleId: 'chief-of-staff', ...(access && { access }) });

  /** A job as the user would have it set up in `sessionId`, due as `rule` says. */
  const createJob = async (
    agent: Awaited<ReturnType<typeof hire>>,
    rule: ScheduleRule,
    extra: {
      ifMissed?: 'run' | 'skip';
      scopeCap?: { tools: string[]; connectors: string[]; mode?: 'auto' | 'manual' };
      timeZone?: string;
      createdBy?: string;
      sessionId?: string;
    } = {},
  ) =>
    transaction(harness.db, (tx) =>
      jobs.create(tx, {
        tenantId: TENANT,
        projectId: agent.session.projectId,
        agentId: agent.agent.id,
        sessionId: extra.sessionId ?? agent.session.id,
        createdBy: extra.createdBy ?? null,
        sourceKey: null,
        name: 'Weekly GitHub summary',
        instruction: 'Summarise last week on GitHub.',
        rule,
        timeZone: extra.timeZone ?? null,
        ifMissed: extra.ifMissed ?? 'run',
        scopeCap: extra.scopeCap ?? null,
      }),
    );

  type Hired = Awaited<ReturnType<typeof hire>>;

  /** `from`'s chat, assigned to `to`. */
  const assignChat = (from: Hired, to: Hired) =>
    transaction(harness.db, async (tx) => {
      const sessionId = from.session.id;
      await chat.setAgent(tx, TENANT, sessionId, to.agent.id);
      await chat.insertMessage(tx, {
        tenantId: TENANT,
        sessionId,
        author: 'agent',
        agentId: to.agent.id,
        taskId: null,
        replyTo: null,
        content: '',
        attachments: [],
        status: 'complete',
        parts: [
          {
            type: 'chat-assigned',
            from: from.agent.id,
            to: to.agent.id,
            picked: true,
            taken: true,
          },
        ],
        quiet: true,
      });
    });

  const runPosts = async (sessionId: string) =>
    (await chat.listMessages(TENANT, sessionId)).filter((message) =>
      message.parts.some((part) => part.type === 'run'),
    );
  const runOf = (message: Message | undefined): RunPart | undefined =>
    message?.parts.find((part): part is RunPart => part.type === 'run');
  const runTasks = () =>
    harness.db.kysely
      .selectFrom('tasks')
      .selectAll()
      .where('kind', '=', SCHEDULED_RUN)
      .orderBy('created_at')
      .execute();
  const fireJobs = (id: string) =>
    harness.db.kysely
      .selectFrom('jobs')
      .selectAll()
      .where('dedupe_key', '=', fireKey(id))
      .execute();
  /** Wake the workers, as the real clock would when what they wait for comes due. */
  const wakeWorkers = () =>
    transaction(harness.db, async (tx) => {
      await harness.wake.notify(tx, 'system');
      await harness.wake.notify(tx, 'llm');
    });
  const advance = async (ms: number) => {
    clock.advance(ms);
    await wakeWorkers();
  };
  /** Lease a job's queued run as another worker would, or give it back due now. */
  const leaseFireJob = async (id: string, owner: string | null) => {
    await harness.db.kysely
      .updateTable('jobs')
      .set({
        lease_owner: owner,
        lease_until: owner ? clock.now() + 100 * HOUR : null,
        ...(owner === null && { run_at: clock.now() }),
      })
      .where('dedupe_key', '=', fireKey(id))
      .execute();
    if (owner === null) await wakeWorkers();
  };

  /** What a tool sees when `agent` calls it from a chat task with `scope`. */
  const toolContext = async (
    agent: Awaited<ReturnType<typeof hire>>,
    scope: { tools: string[]; connectors: string[]; mode?: 'auto' | 'manual' } = {
      tools: ['web'],
      connectors: [],
    },
  ) => {
    const task = await transaction(harness.db, (tx) =>
      harness.tasks.create(tx, {
        tenantId: TENANT,
        kind: 'test',
        goal: 'test',
        doneWhen: 'test',
        trigger: { kind: 'user' },
        owner: 'user',
        scope,
        budget: {},
        agentId: agent.agent.id,
        projectId: agent.session.projectId,
        sessionId: agent.session.id,
      }),
    );
    return {
      task,
      context: {
        tenantId: TENANT,
        agentId: agent.agent.id,
        taskId: task.id,
        projectId: agent.session.projectId,
        sessionId: agent.session.id,
        callId: 'call-1',
        signal: new AbortController().signal,
      },
    };
  };
  const tool = (name: string) => {
    const found = scheduleTools({
      db: harness.db,
      clock,
      jobs,
      scheduler,
      chat,
      agents,
      projects,
      tasks: harness.tasks,
    }).find((each) => each.name === name);
    if (!found) throw new Error(`no tool ${name}`);
    return found;
  };

  it('sets up a job from chat, shows its card and queues its first run', async () => {
    const max = await hire();
    state.schedule = {
      name: 'Weekly GitHub summary',
      instruction: 'Summarise last week on GitHub.',
      when: { kind: 'repeat', cron: '0 9 * * 1' },
      timeZone: null,
      ifMissed: 'run',
      requestedByUser: true,
    };
    await service.send(TENANT, max.session.id, {
      content: 'Every Monday at 9, summarise GitHub',
      attachments: [],
    });
    await expect.poll(() => jobs.list(TENANT), { timeout: 5000 }).toHaveLength(1);
    const [job] = await jobs.list(TENANT);
    if (!job) throw new Error('no job');
    expect(job).toMatchObject({ agentId: max.agent.id, createdBy: null, status: 'active' });
    expect(job.nextRuns).toHaveLength(3);
    // 09:00 on Mondays in London, a week apart.
    expect(new Date(job.nextRuns[0] ?? 0).getUTCDay()).toBe(1);
    expect((job.nextRuns[1] ?? 0) - (job.nextRuns[0] ?? 0)).toBe(7 * 24 * HOUR);
    const messages = await chat.listMessages(TENANT, max.session.id);
    expect(messages.flatMap((message) => message.parts)).toContainEqual({
      type: 'job',
      jobId: job.id,
      view: 'card',
    });
    expect(await fireJobs(job.id)).toHaveLength(1);
  });

  it('runs a due job in its chat, then finishes a one-time job', async () => {
    const max = await hire();
    const job = await createJob(max, { kind: 'once', at: clock.now() + HOUR });
    await advance(HOUR);
    await expect
      .poll(async () => (await jobs.view(TENANT, job.id))?.status, { timeout: 5000 })
      .toBe('finished');
    const [post] = await runPosts(max.session.id);
    expect(post?.content).toBe('Done.');
    expect(runOf(post)).toMatchObject({ late: false, skipped: null, attempt: 1, error: null });
    expect(runOf(post)?.finishedAt).not.toBeNull();
    expect((await jobs.view(TENANT, job.id))?.lastRun?.state).toBe('finished');
    expect(await fireJobs(job.id)).toHaveLength(0);
  });

  it('shows and lets an agent act on only the jobs of the project it works in', async () => {
    const max = await hire();
    const job = await createJob(max, { kind: 'cron', cron: '0 9 * * 1' });
    const elsewhere = await projects.create(TENANT, { name: 'Personal' });
    const there = await transaction(harness.db, (tx) =>
      chat.createSession(tx, {
        tenantId: TENANT,
        projectId: elsewhere.id,
        agentId: max.agent.id,
        title: 'Elsewhere',
      }),
    );
    const { context } = await toolContext({ ...max, session: there });
    const run = (name: string, input: unknown) => {
      const found = tool(name);
      return found.run(found.input.parse(input), context);
    };
    expect(await run('list_jobs', { show: false })).toEqual({ jobs: [] });
    await expect(run('show_job', { jobId: job.id })).rejects.toThrow('No such job');
    await expect(run('run_job_now', { jobId: job.id })).rejects.toThrow('No such job');
    await expect(run('delete_job', { jobId: job.id })).rejects.toThrow('No such job');
    expect((await jobs.get(TENANT, job.id))?.status).toBe('active');

    const home = await toolContext(max);
    const listed = await tool('list_jobs').run({ show: false, finished: false }, home.context);
    expect(listed).toMatchObject({ jobs: [expect.anything()] });
  });

  it('starts no run for an agent switched off in the job’s project', async () => {
    const max = await hire();
    const job = await createJob(max, { kind: 'once', at: clock.now() + HOUR });
    await projects.update(TENANT, max.session.projectId, { agentIds: [] });
    await advance(HOUR);
    await expect
      .poll(async () => (await jobs.view(TENANT, job.id))?.lastRun?.state, { timeout: 5000 })
      .toBe('failed');
    const [post] = await runPosts(max.session.id);
    expect(runOf(post)?.error).toContain('switched off in this project');
    expect(await runTasks()).toHaveLength(0);
  });

  it('starts no run in a project archived after the job was made, and pauses it till unarchived', async () => {
    const max = await hire();
    const job = await createJob(max, { kind: 'cron', cron: '0 * * * *' });
    // As a job made while the project was being archived: archiving didn't see it to pause it.
    await harness.db.kysely
      .updateTable('projects')
      .set({ archived_at: clock.now() })
      .where('id', '=', max.session.projectId)
      .execute();
    await advance(HOUR);
    await expect
      .poll(async () => (await jobs.view(TENANT, job.id))?.status, { timeout: 5000 })
      .toBe('paused');
    expect(await runTasks()).toHaveLength(0);
    expect(await runPosts(max.session.id)).toEqual([]);
    const stored = await transaction(harness.db, (tx) => jobs.lock(tx, TENANT, job.id));
    expect(stored?.pausedByArchive).toBe(true);
  });

  it('marks the chat unread when a run ends, not when it starts', async () => {
    const max = await hire();
    await chat.markSeen(TENANT, max.session.id);
    let finish = () => {};
    const finishing = new Promise<void>((resolve) => {
      finish = resolve;
    });
    state.beforeCall = () => finishing;
    await createJob(max, { kind: 'once', at: clock.now() + HOUR });
    await advance(HOUR);
    await expect
      .poll(async () => (await runPosts(max.session.id))[0]?.status, { timeout: 5000 })
      .toBe('streaming');
    expect((await chat.getSession(TENANT, max.session.id))?.unread).toBe(false);

    finish();
    await expect
      .poll(async () => (await chat.getSession(TENANT, max.session.id))?.unread, { timeout: 5000 })
      .toBe(true);
    expect((await runPosts(max.session.id))[0]?.status).toBe('complete');
  });

  it('shows a later reply the run as the turn it answered, then what the agent wrote', async () => {
    const max = await hire();
    // The job was set up from this message.
    await transaction(harness.db, (tx) =>
      chat.insertMessage(tx, {
        tenantId: TENANT,
        sessionId: max.session.id,
        author: 'user',
        agentId: null,
        taskId: null,
        replyTo: null,
        content: 'Every Monday, summarise GitHub',
        attachments: [],
        status: 'complete',
      }),
    );
    const job = await createJob(max, { kind: 'once', at: clock.now() + HOUR });
    await advance(HOUR);
    await expect
      .poll(async () => (await jobs.view(TENANT, job.id))?.status, { timeout: 5000 })
      .toBe('finished');
    const prompts: ModelPrompt[] = [];
    state.prompts = prompts;
    const { reply } = await service.send(TENANT, max.session.id, {
      content: 'Thanks. What did it find?',
      attachments: [],
    });
    await expect
      .poll(async () => (await chat.getMessage(TENANT, reply.id))?.status, { timeout: 5000 })
      .toBe('complete');
    const sent = (prompts[0] ?? []).map((message) => JSON.stringify(message));
    const header = `[Scheduled run of \\"Weekly GitHub summary\\" (job ${job.id})`;
    const at = sent.findIndex((message) => message.includes(header));
    expect(at).toBeGreaterThan(-1);
    expect(sent[at]).toContain('"role":"user"');
    expect(sent[at + 1]).toContain('"role":"assistant"');
    expect(sent[at + 1]).toContain('Done.');
  });

  it('makes up a missed run once, late, or skips it when told to', async () => {
    const max = await hire();
    const hourly: ScheduleRule = { kind: 'cron', cron: '0 * * * *' };
    const late = await createJob(max, hourly);
    const skipped = await createJob(max, hourly, { ifMissed: 'skip' });
    // Asleep through five due times.
    await advance(5 * HOUR + LATE_AFTER_MS);
    await expect.poll(() => runPosts(max.session.id), { timeout: 5000 }).toHaveLength(2);
    await expect
      .poll(async () => (await jobs.view(TENANT, late.id))?.lastRun?.state, { timeout: 5000 })
      .toBe('finished');
    const posts = await runPosts(max.session.id);
    const byJob = (id: string) => posts.map(runOf).filter((run) => run?.jobId === id);
    expect(byJob(late.id)).toEqual([expect.objectContaining({ late: true, skipped: null })]);
    expect(byJob(skipped.id)).toEqual([expect.objectContaining({ skipped: 'missed' })]);
    // Each runs next on the hour after now, not at the times it missed.
    for (const id of [late.id, skipped.id]) {
      const next = (await jobs.view(TENANT, id))?.nextRuns[0] ?? 0;
      expect(next).toBeGreaterThan(clock.now());
      expect(next - clock.now()).toBeLessThanOrEqual(HOUR);
    }
    expect(await runTasks()).toHaveLength(1);
  });

  it('skips a run while the previous one is still going', async () => {
    const max = await hire();
    state.mode = 'hang';
    const job = await createJob(max, { kind: 'cron', cron: '0 * * * *' });
    await advance(HOUR);
    await expect.poll(() => runPosts(max.session.id), { timeout: 5000 }).toHaveLength(1);
    await advance(HOUR);
    await expect.poll(() => runPosts(max.session.id), { timeout: 5000 }).toHaveLength(2);
    expect(runOf((await runPosts(max.session.id))[1])?.skipped).toBe('overlap');
    // The run still going is the job's latest, until it ends.
    expect((await jobs.view(TENANT, job.id))?.lastRun?.state).toBe('running');
    const [task] = await runTasks();
    if (task) await harness.runner.kill(TENANT, task.id);
    await expect
      .poll(async () => (await jobs.view(TENANT, job.id))?.lastRun?.state, { timeout: 5000 })
      .toBe('stopped');
    expect(runOf((await runPosts(max.session.id))[1])?.skipped).toBe('overlap');
  });

  it('tries a failed run three times, then reports it and keeps the job', async () => {
    const max = await hire();
    state.mode = 'broken';
    const job = await createJob(max, { kind: 'cron', cron: '0 9 * * 1' });
    const published: unknown[] = [];
    harness.events.subscribe(({ event }) => {
      if (event.type === 'task' && event.task.state === 'failed') published.push(event.task.result);
    });
    const view = () => jobs.view(TENANT, job.id);
    const due = (await view())?.nextRuns[0] ?? 0;
    await advance(due - clock.now());
    for (const tries of [1, 2]) {
      await expect.poll(async () => (await runTasks()).length, { timeout: 5000 }).toBe(tries);
      await expect
        .poll(async () => (await view())?.lastRun?.state, { timeout: 5000 })
        .toBe('retrying');
      await advance(RETRY_AFTER_MS);
    }
    await expect.poll(async () => (await view())?.lastRun?.state, { timeout: 5000 }).toBe('failed');
    expect((await runTasks()).map((task) => task.state)).toEqual(['failed', 'failed', 'failed']);
    const posts = await runPosts(max.session.id);
    expect(posts).toHaveLength(1);
    expect(runOf(posts[0])).toMatchObject({ attempt: 3, retryAt: null });
    expect(runOf(posts[0])?.error).toBeTruthy();
    expect((await view())?.status).toBe('active');
    // Only the last failure is published unmarked, so only it is reported.
    expect(published).toEqual([
      expect.objectContaining({ retrying: true }),
      expect.objectContaining({ retrying: true }),
      { error: expect.any(String) },
    ]);
  });

  it('starts no run in an archived chat, and posts nothing there', async () => {
    const max = await hire();
    const hourly = await createJob(max, { kind: 'cron', cron: '0 * * * *' });
    const once = await createJob(max, { kind: 'once', at: clock.now() + HOUR });
    await chat.updateSession(TENANT, max.session.id, { archived: true });
    await advance(HOUR);
    await expect
      .poll(async () => (await jobs.view(TENANT, once.id))?.status, { timeout: 5000 })
      .toBe('finished');
    await expect
      .poll(async () => (await jobs.view(TENANT, hourly.id))?.nextRuns[0], { timeout: 5000 })
      .toBeGreaterThan(clock.now());
    await expect(scheduler.runNow(TENANT, hourly.id)).rejects.toMatchObject({ code: 'conflict' });
    expect(await runPosts(max.session.id)).toEqual([]);
    expect(await runTasks()).toHaveLength(0);
  });

  const sendEmail = {
    tool: 'email',
    actionType: 'email.send',
    label: 'Send an email',
    input: {},
    covers: [{ key: 'email.send', label: 'Send email' }],
    refusedBy: [],
    once: false,
    always: 'chat' as const,
  };
  /** The user's answer to "Send email?", holding for the rest of the chat. */
  const answer = (tx: Tx, sessionId: string) =>
    recordAnswer(tx, {
      tenantId: TENANT,
      sessionId,
      covers: sendEmail.covers,
      answer: 'allow',
      now: clock.now(),
    });
  const answersIn = (sessionId: string) =>
    harness.db.kysely
      .selectFrom('chat_permissions')
      .select('id')
      .where('session_id', '=', sessionId)
      .execute();

  it('deletes a chat for good: its work stops, and its jobs and folder go with it', async () => {
    const max = await hire();
    const other = await hire();
    const job = await createJob(max, { kind: 'cron', cron: '0 * * * *' });
    const kept = await createJob(other, { kind: 'cron', cron: '0 * * * *' });
    const files = new ProjectFiles(tmpdir());
    const folder = `sessions/${max.session.id}`;
    await files.write(max.session.projectId, `${folder}/notes.md`, Buffer.from('Notes'));
    state.mode = 'hang';
    const { reply } = await service.send(TENANT, max.session.id, {
      content: 'Hi',
      attachments: [],
    });
    const taskId = (await chat.getMessage(TENANT, reply.id))?.taskId ?? '';
    await transaction(harness.db, (tx) =>
      approvals.add(tx, {
        tenantId: TENANT,
        sessionId: max.session.id,
        taskId,
        agentId: max.agent.id,
        actionKey: `key-${taskId}`,
        action: sendEmail,
      }),
    );
    await transaction(harness.db, (tx) => answer(tx, max.session.id));
    const deleted: unknown[] = [];
    harness.events.subscribe(
      ({ event }) => event.type === 'session.deleted' && deleted.push(event),
    );
    const closed: string[] = [];
    const deps = {
      db: harness.db,
      chat,
      chatService: service,
      runner: harness.runner,
      jobs,
      files,
      artifacts: new Artifacts(harness.db, clock, files),
      snapshots: { forget: async (keys: readonly string[]) => void forgotten.push(...keys) },
      kept: { close: (id: string) => void closed.push(id) },
    };

    expect(await deleteChat(deps, TENANT, max.session.id)).toBe(true);
    expect(await chat.getSession(TENANT, max.session.id)).toBeUndefined();
    expect(await chat.listMessages(TENANT, max.session.id)).toEqual([]);
    expect(await approvals.ofSession(TENANT, max.session.id)).toEqual([]);
    expect(await answersIn(max.session.id)).toEqual([]);
    expect(await jobs.view(TENANT, job.id)).toBeUndefined();
    expect(await fireJobs(job.id)).toHaveLength(0);
    expect((await jobs.view(TENANT, kept.id))?.status).toBe('active');
    expect(await files.list(max.session.projectId, 'sessions')).toEqual([]);
    // The reply being written was stopped; the task stays for the agent's usage history.
    expect((await harness.tasks.get(TENANT, taskId))?.state).toBe('discarded');
    expect(deleted).toEqual([{ type: 'session.deleted', sessionId: max.session.id }]);
    expect(forgotten).toContain(max.session.id);
    expect(await deleteChat(deps, TENANT, max.session.id)).toBe(false);
    expect(closed).toEqual([max.session.id]);
  });

  it('stops work started while a chat is being deleted, before its folder goes', async () => {
    const max = await hire();
    const files = new ProjectFiles(tmpdir());
    await files.write(
      max.session.projectId,
      `sessions/${max.session.id}/notes.md`,
      Buffer.from('Notes'),
    );
    state.mode = 'hang';
    let late = '';
    const steps: string[] = [];
    const deps = {
      db: harness.db,
      chat,
      jobs,
      chatService: {
        // A message sent from another window just after the chat's work was stopped.
        stopTasks: async (tenantId: string, sessionId: string) => {
          const stopped = await service.stopTasks(tenantId, sessionId);
          if (!late) {
            const { reply } = await service.send(TENANT, sessionId, {
              content: 'Hi',
              attachments: [],
            });
            late = (await chat.getMessage(TENANT, reply.id))?.taskId ?? '';
          }
          return stopped;
        },
      },
      runner: {
        ended: async (ids: string[]) => {
          await harness.runner.ended(ids);
          steps.push(`ended [${ids.join()}]`);
        },
      },
      files: {
        remove: async (projectId: string, path: string) => {
          steps.push('folder removed');
          await files.remove(projectId, path);
        },
      },
      artifacts: new Artifacts(harness.db, clock, files),
      snapshots: { forget: async (keys: readonly string[]) => void forgotten.push(...keys) },
      kept: new KeptAgents(),
    };

    expect(await deleteChat(deps, TENANT, max.session.id)).toBe(true);
    expect((await harness.tasks.get(TENANT, late))?.state).toBe('discarded');
    expect(steps).toEqual(['ended []', `ended [${late}]`, 'folder removed']);
    expect(await files.list(max.session.projectId, 'sessions')).toEqual([]);
    await expect(
      service.send(TENANT, max.session.id, { content: 'Hi', attachments: [] }),
    ).rejects.toMatchObject({ code: 'not-found' });
  });

  /** Runs `write` until it calls `hold`, deletes the chat meanwhile, then lets `write` go on. */
  const deleteDuring = async <T>(
    sessionId: string,
    write: (hold: () => Promise<void>) => Promise<T>,
  ): Promise<T> => {
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let holding = () => {};
    const held = new Promise<void>((resolve) => {
      holding = resolve;
    });
    const writing = write(async () => {
      holding();
      await released;
    });
    await held;
    const deps = {
      db: harness.db,
      chat,
      chatService: service,
      runner: harness.runner,
      jobs,
      files: new ProjectFiles(tmpdir()),
      artifacts: new Artifacts(harness.db, clock, new ProjectFiles(tmpdir())),
      snapshots: { forget: async (keys: readonly string[]) => void forgotten.push(...keys) },
      kept: new KeptAgents(),
    };
    const deleting = deleteChat(deps, TENANT, sessionId);
    // Long enough for the delete to be waiting on the writer, where it would deadlock or miss
    // what the writer adds.
    await new Promise((resolve) => setTimeout(resolve, 200));
    release();
    const written = await writing;
    expect(await deleting).toBe(true);
    const left = await harness.db.kysely
      .selectFrom('messages')
      .select('id')
      .where('session_id', '=', sessionId)
      .execute();
    expect(left).toEqual([]);
    return written;
  };

  it('deletes a chat while a message is being sent to it, leaving nothing behind', async () => {
    const max = await hire();
    state.mode = 'hang';
    let hold = async () => {};
    // The send pauses once it holds the chat, as a slow one would.
    const pausing = new Proxy(agents, {
      get: (target, property) =>
        property === 'get'
          ? async (...args: Parameters<AgentStore['get']>) => {
              await hold();
              return target.get(...args);
            }
          : Reflect.get(target, property, target),
    });
    const sender = new ChatService({ ...serviceDeps, agents: pausing });
    const { reply } = await deleteDuring(max.session.id, (paused) => {
      hold = paused;
      return sender.send(TENANT, max.session.id, { content: 'Hi', attachments: [] });
    });
    const task = await harness.tasks.get(TENANT, reply.taskId ?? '');
    expect(task?.state).toBe('discarded');
  });

  it('deletes a chat while a reply in it is finishing, without deadlock', async () => {
    const max = await hire();
    const earlier = await transaction(harness.db, (tx) =>
      chat.insertMessage(tx, {
        tenantId: TENANT,
        sessionId: max.session.id,
        author: 'agent',
        agentId: max.agent.id,
        taskId: null,
        replyTo: null,
        content: 'Hi',
        attachments: [],
        status: 'streaming',
      }),
    );
    // A reply finishing updates its message, then the chat.
    await deleteDuring(max.session.id, (hold) =>
      transaction(harness.db, async (tx: Tx) => {
        await chat.updateMessage(tx, TENANT, earlier.id, { content: 'Hi there' });
        await hold();
        await chat.updateMessage(tx, TENANT, earlier.id, { status: 'complete' });
      }),
    );
  });

  it('deletes a chat while an answer in it is being given, without deadlock', async () => {
    const max = await hire();
    const asked = await transaction(harness.db, (tx) =>
      approvals.add(tx, {
        tenantId: TENANT,
        sessionId: max.session.id,
        taskId: 'task-1',
        agentId: max.agent.id,
        actionKey: 'email-1',
        action: sendEmail,
      }),
    );
    // Giving an answer holds the chat, then settles its questions and records what holds.
    await deleteDuring(max.session.id, (hold) =>
      transaction(harness.db, async (tx: Tx) => {
        await lockChat(harness.db, tx, TENANT, max.session.id);
        await hold();
        await approvals.markDone(tx, TENANT, asked.id);
        await answer(tx, max.session.id);
      }),
    );
    expect(await approvals.ofSession(TENANT, max.session.id)).toEqual([]);
    expect(await answersIn(max.session.id)).toEqual([]);
  });

  it('still deletes a chat whose folder can’t be removed', async () => {
    const max = await hire();
    const deps = {
      db: harness.db,
      chat,
      jobs,
      chatService: service,
      runner: harness.runner,
      files: {
        remove: async () => {
          throw new Error('EACCES: permission denied');
        },
      },
      artifacts: new Artifacts(harness.db, clock, new ProjectFiles(tmpdir())),
      snapshots: { forget: async (keys: readonly string[]) => void forgotten.push(...keys) },
      kept: new KeptAgents(),
    };
    expect(await deleteChat(deps, TENANT, max.session.id)).toBe(true);
    expect(await chat.getSession(TENANT, max.session.id)).toBeUndefined();
  });

  it('starts no run for jobs that outlived their chat, and deletes them when due', async () => {
    const max = await hire();
    // Two, due together, as jobs an agent set up while their chat was being deleted.
    const job = await createJob(max, { kind: 'cron', cron: '0 * * * *' });
    const other = await createJob(max, { kind: 'cron', cron: '0 * * * *' });
    await transaction(harness.db, (tx) => chat.deleteSession(tx, TENANT, max.session.id));
    await expect(scheduler.runNow(TENANT, job.id)).rejects.toMatchObject({ code: 'conflict' });
    await advance(HOUR);
    for (const id of [job.id, other.id]) {
      await expect
        .poll(async () => (await jobs.view(TENANT, id))?.status, { timeout: 5000 })
        .toBe('deleted');
      expect(await fireJobs(id)).toHaveLength(0);
    }
    expect(await runTasks()).toHaveLength(0);
  });

  it('stops trying a failed run again once its chat is archived', async () => {
    const max = await hire();
    state.mode = 'broken';
    const job = await createJob(max, { kind: 'cron', cron: '0 9 * * 1' });
    const view = () => jobs.view(TENANT, job.id);
    await advance(((await view())?.nextRuns[0] ?? 0) - clock.now());
    await expect
      .poll(async () => (await view())?.lastRun?.state, { timeout: 5000 })
      .toBe('retrying');
    await chat.updateSession(TENANT, max.session.id, { archived: true });
    await advance(RETRY_AFTER_MS);
    await expect
      .poll(async () => (await view())?.lastRun?.state, { timeout: 5000 })
      .toBe('stopped');
    expect(await runTasks()).toHaveLength(1);
  });

  it('does not try again a run that already acted outside tippi', async () => {
    const max = await hire();
    state.mode = 'broken';
    // The try sent something, then the model failed.
    state.beforeCall = async () => {
      const [task] = await runTasks();
      if (!task) return;
      await harness.db.kysely
        .insertInto('side_effects')
        .values({
          id: `effect-${task.id}`,
          tenant_id: TENANT,
          task_id: task.id,
          idempotency_key: `${task.id}:release:send`,
          kind: 'email.send',
          intent: '{}',
          status: 'succeeded',
          result: '{}',
          created_at: clock.now(),
          updated_at: clock.now(),
        })
        .onConflict((conflict) => conflict.doNothing())
        .execute();
    };
    const job = await createJob(max, { kind: 'once', at: clock.now() + HOUR });
    await advance(HOUR);
    await expect
      .poll(async () => (await jobs.view(TENANT, job.id))?.lastRun?.state, { timeout: 5000 })
      .toBe('failed');
    expect((await jobs.view(TENANT, job.id))?.lastRun?.error).toContain('not tried again');
    expect(await runTasks()).toHaveLength(1);
  });

  it('never gives a run more access than whoever set it up', async () => {
    const max = await hire({ tools: ['web', 'files'], connectors: ['github'] });
    await createJob(
      max,
      { kind: 'once', at: clock.now() + HOUR },
      {
        scopeCap: { tools: ['web'], connectors: [] },
      },
    );
    await advance(HOUR);
    await expect.poll(async () => (await runTasks()).length, { timeout: 5000 }).toBe(1);
    const [task] = await runTasks();
    expect(JSON.parse(task?.scope ?? '{}')).toEqual({
      tools: ['web'],
      connectors: [],
      mode: 'manual',
    });
  });

  it('runs a job capped by Manual work in Manual, even when the app runs in Auto', async () => {
    await setPermissionSettings(harness.db, clock, TENANT, { mode: 'auto' });
    const max = await hire();
    const scopeCap = { tools: ['web'], connectors: [] };
    await createJob(max, { kind: 'once', at: clock.now() + HOUR }, { scopeCap });
    await createJob(
      max,
      { kind: 'once', at: clock.now() + HOUR },
      { scopeCap: { ...scopeCap, mode: 'manual' } },
    );
    await advance(HOUR);
    await expect.poll(async () => (await runTasks()).length, { timeout: 5000 }).toBe(2);
    const modes = (await runTasks()).map((task) => JSON.parse(task.scope).mode);
    expect(modes.sort()).toEqual(['auto', 'manual']);
  });

  it('runs a job handed to a teammate in the stricter of the two modes, not the chat’s', async () => {
    const max = await hire();
    const ada = await agents.hire(TENANT, { roleId: 'software-engineer' });
    await agents.update(TENANT, ada.agent.id, { permissionMode: 'manual' });
    await chat.setPermissionMode(TENANT, max.session.id, 'auto');
    await createJob(
      ada,
      { kind: 'once', at: clock.now() + HOUR },
      // Asked for by the user, so recorded with no creator: still a hand-off.
      { sessionId: max.session.id },
    );
    await advance(HOUR);
    await expect.poll(async () => (await runTasks()).length, { timeout: 5000 }).toBe(1);
    const [task] = await runTasks();
    expect(JSON.parse(task?.scope ?? '{}').mode).toBe('manual');
  });

  it.each([
    { mode: 'manual', own: 'auto' },
    { mode: 'auto', own: 'manual' },
  ] as const)(
    'keeps the runs of a job in a chat on $mode so once the chat is assigned away',
    async ({ mode, own }) => {
      const max = await hire();
      const ada = await agents.hire(TENANT, { roleId: 'software-engineer' });
      await agents.update(TENANT, max.agent.id, { permissionMode: own });
      await chat.setPermissionMode(TENANT, max.session.id, mode);
      await createJob(max, { kind: 'once', at: clock.now() + HOUR });
      await assignChat(max, ada);
      await advance(HOUR);
      await expect.poll(async () => (await runTasks()).length, { timeout: 5000 }).toBe(1);
      const [task] = await runTasks();
      expect(task?.agent_id).toBe(max.agent.id);
      expect(JSON.parse(task?.scope ?? '{}').mode).toBe(mode);
    },
  );

  it('keeps a teammate’s job in the teammate’s stricter mode once it has the chat', async () => {
    const max = await hire();
    const ada = await agents.hire(TENANT, { roleId: 'software-engineer' });
    await agents.update(TENANT, ada.agent.id, { permissionMode: 'manual' });
    await chat.setPermissionMode(TENANT, max.session.id, 'auto');
    await createJob(ada, { kind: 'once', at: clock.now() + HOUR }, { sessionId: max.session.id });
    await assignChat(max, ada);
    await advance(HOUR);
    await expect.poll(async () => (await runTasks()).length, { timeout: 5000 }).toBe(1);
    const [task] = await runTasks();
    expect(JSON.parse(task?.scope ?? '{}').mode).toBe('manual');
  });

  it('runs a job moved to the agent the chat was assigned to in the chat’s mode', async () => {
    const max = await hire();
    const ada = await agents.hire(TENANT, { roleId: 'software-engineer' });
    await agents.update(TENANT, ada.agent.id, { permissionMode: 'auto' });
    await chat.setPermissionMode(TENANT, max.session.id, 'manual');
    const job = await createJob(max, { kind: 'once', at: clock.now() + HOUR });
    await assignChat(max, ada);
    await harness.db.kysely
      .updateTable('scheduled_jobs')
      .set({ agent_id: ada.agent.id })
      .where('id', '=', job.id)
      .execute();
    await advance(HOUR);
    await expect.poll(async () => (await runTasks()).length, { timeout: 5000 }).toBe(1);
    const [task] = await runTasks();
    expect(task?.agent_id).toBe(ada.agent.id);
    expect(JSON.parse(task?.scope ?? '{}').mode).toBe('manual');
  });

  it('keeps the queued run in step with pause, resume, delete and undo', async () => {
    const max = await hire();
    const job = await createJob(max, { kind: 'cron', cron: '0 9 * * 1' });
    await scheduler.pause(TENANT, job.id);
    expect(await fireJobs(job.id)).toHaveLength(0);
    expect((await jobs.view(TENANT, job.id))?.nextRuns).toEqual([]);
    await scheduler.resume(TENANT, job.id);
    expect(await fireJobs(job.id)).toHaveLength(1);
    await scheduler.remove(TENANT, job.id);
    expect(await fireJobs(job.id)).toHaveLength(0);
    expect(await jobs.list(TENANT)).toEqual([]);
    await scheduler.resume(TENANT, job.id);
    expect((await jobs.view(TENANT, job.id))?.status).toBe('active');
    expect(await fireJobs(job.id)).toHaveLength(1);
    // Undo puts a paused job back paused.
    await scheduler.pause(TENANT, job.id);
    await scheduler.remove(TENANT, job.id);
    await scheduler.resume(TENANT, job.id);
    expect((await jobs.view(TENANT, job.id))?.status).toBe('paused');
    expect(await fireJobs(job.id)).toHaveLength(0);
  });

  it('runs a job once for a "run now" call replayed after a crash', async () => {
    const max = await hire();
    const job = await createJob(max, { kind: 'cron', cron: '0 9 * * 1' });
    const runNow = tool('run_job_now');
    const { context } = await toolContext(max);
    const input = runNow.input.parse({ jobId: job.id });
    await runNow.run(input, context);
    await expect
      .poll(async () => (await jobs.view(TENANT, job.id))?.lastRun?.state, { timeout: 5000 })
      .toBe('finished');
    await runNow.run(input, context);
    expect(await runTasks()).toHaveLength(1);
    // A new call, from a later turn, runs it again.
    await runNow.run(input, (await toolContext(max)).context);
    expect(await runTasks()).toHaveLength(2);
  });

  it('moves a job to 10:00 and runs it then, not at the old time', async () => {
    const max = await hire();
    const job = await createJob(max, { kind: 'cron', cron: '0 9 * * 1' });
    const before = (await jobs.view(TENANT, job.id))?.nextRuns[0] ?? 0;
    await scheduler.edit(TENANT, job.id, { rule: { kind: 'cron', cron: '0 10 * * 1' } }, 'user');
    const [queued] = await fireJobs(job.id);
    expect(Number(queued?.run_at)).toBe(before + HOUR);
    await expect(
      scheduler.edit(TENANT, job.id, { rule: { kind: 'cron', cron: '* * * * *' } }, 'user'),
    ).rejects.toThrow('at most once every 10 minutes');
  });

  it('queues the moved run of a job changed while its old run was being picked up', async () => {
    const max = await hire();
    const job = await createJob(max, { kind: 'cron', cron: '0 9 * * 1' });
    const before = (await jobs.get(TENANT, job.id))?.nextRunAt ?? 0;
    await leaseFireJob(job.id, 'another-worker');
    await scheduler.edit(TENANT, job.id, { rule: { kind: 'cron', cron: '0 10 * * 1' } }, 'user');
    // The leased old run holds the queue slot; when it fires, it finds the job moved.
    await leaseFireJob(job.id, null);
    await expect
      .poll(async () => (await fireJobs(job.id)).map((row) => Number(row.run_at)), {
        timeout: 5000,
      })
      .toEqual([before + HOUR]);
    expect(await runTasks()).toHaveLength(0);
  });

  it('keeps a run already due when the Mac moves zones', async () => {
    const max = await hire();
    const due = clock.now() + HOUR;
    const job = await createJob(max, { kind: 'once', at: due });
    // Asleep past the run; on waking, the zone check comes before the run is picked up.
    await leaseFireJob(job.id, 'another-worker');
    await advance(2 * HOUR);
    await scheduler.rezone();
    expect((await jobs.get(TENANT, job.id))?.nextRunAt).toBe(due);
    await leaseFireJob(job.id, null);
    await expect
      .poll(async () => (await jobs.view(TENANT, job.id))?.status, { timeout: 5000 })
      .toBe('finished');
    expect(runOf((await runPosts(max.session.id))[0])).toMatchObject({ late: true, dueAt: due });
  });

  it('keeps a schedule going after its queued run fails for good', async () => {
    const max = await hire();
    const job = await createJob(max, { kind: 'cron', cron: '0 9 * * 1' });
    const due = (await jobs.get(TENANT, job.id))?.nextRunAt ?? 0;
    const [row] = await fireJobs(job.id);
    if (!row) throw new Error('no queued run');
    await runs.lost(jobFromRow(row));
    const lost = await jobs.view(TENANT, job.id);
    expect(lost?.status).toBe('active');
    expect(lost?.lastRun).toMatchObject({ state: 'failed', dueAt: due });
    expect(lost?.nextRuns[0]).toBe(due + 7 * 24 * HOUR);
    expect((await fireJobs(job.id)).map((queued) => Number(queued.run_at))).toEqual([
      due + 7 * 24 * HOUR,
    ]);
  });

  it('reads a new time on the Mac clock when an agent unpins the zone', async () => {
    const max = await hire();
    const job = await createJob(
      max,
      { kind: 'cron', cron: '0 9 * * 1' },
      {
        timeZone: 'America/New_York',
      },
    );
    const update = tool('update_job');
    const { context } = await toolContext(max);
    const at = localDateTime(clock.now() + 24 * HOUR, ZONE);
    await update.run(
      update.input.parse({
        jobId: job.id,
        timeZone: null,
        when: { kind: 'once', at },
        note: 'on my clock',
      }),
      context,
    );
    const updated = await jobs.get(TENANT, job.id);
    expect(updated?.timeZone).toBeNull();
    expect(updated?.rule).toEqual({ kind: 'once', at: atLocal(at, ZONE) });
  });

  it('caps a job at an agent’s access only when it changes what the job does', async () => {
    const max = await hire();
    const job = await createJob(max, { kind: 'cron', cron: '0 9 * * 1' });
    const by = { agentId: max.agent.id, scope: { tools: ['web'], connectors: [] } };
    await scheduler.edit(TENANT, job.id, { name: 'Monday GitHub summary' }, by);
    expect((await jobs.get(TENANT, job.id))?.scopeCap).toBeNull();
    await scheduler.edit(TENANT, job.id, { instruction: 'Summarise GitHub and Linear.' }, by);
    expect((await jobs.get(TENANT, job.id))?.scopeCap).toEqual({ ...by.scope, mode: 'manual' });
  });

  it('keeps a job edited from Manual work in Manual, whatever edits it later', async () => {
    const max = await hire();
    const job = await createJob(max, { kind: 'cron', cron: '0 9 * * 1' });
    const scope = { tools: ['web'], connectors: [] };
    const as = (mode: 'auto' | 'manual') => ({ agentId: max.agent.id, scope: { ...scope, mode } });
    await scheduler.edit(TENANT, job.id, { instruction: 'Summarise GitHub.' }, as('auto'));
    expect((await jobs.get(TENANT, job.id))?.scopeCap?.mode).toBe('auto');
    await scheduler.edit(TENANT, job.id, { instruction: 'Summarise Linear.' }, as('manual'));
    await scheduler.edit(TENANT, job.id, { instruction: 'Summarise both.' }, as('auto'));
    expect((await jobs.get(TENANT, job.id))?.scopeCap?.mode).toBe('manual');
  });

  it('keeps the Mac awake for a run at work, not one waiting on the user', async () => {
    const max = await hire();
    state.mode = 'hang';
    await createJob(max, { kind: 'once', at: clock.now() + HOUR });
    await advance(HOUR);
    await expect.poll(async () => (await runTasks())[0]?.state, { timeout: 5000 }).toBe('running');
    expect((await powerNow(harness.db, TENANT)).keepAwake).toBe(true);
    // A question at 2 a.m. may wait until morning.
    await harness.db.kysely
      .updateTable('tasks')
      .set({
        state: 'waiting',
        waiting_for: JSON.stringify({ kind: 'user', question: 'Which repository?' }),
      })
      .where('kind', '=', SCHEDULED_RUN)
      .execute();
    expect((await powerNow(harness.db, TENANT)).keepAwake).toBe(false);
  });

  it('lets an agent schedule for a teammate only while agents may ask each other', async () => {
    const max = await hire();
    const ada = await agents.hire(TENANT, { roleId: 'software-engineer' });
    const schedule = tool('schedule_job');
    const { context } = await toolContext(max);
    const input = schedule.input.parse({
      name: 'Fact-check the investor update',
      instruction: 'Check the numbers.',
      when: { kind: 'once', at: localDateTime(clock.now() + HOUR, ZONE) },
      agentId: ada.agent.id,
      requestedByUser: false,
    });
    await setTeamSettings(harness.db, clock, TENANT, { askEachOther: false });
    await expect(schedule.run(input, context)).rejects.toThrow('turned off');
    await setTeamSettings(harness.db, clock, TENANT, { askEachOther: true });
    await schedule.run(input, context);
    // The same call again, as after a crash, sets up nothing new.
    await schedule.run(input, context);
    const list = await jobs.list(TENANT);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ agentId: ada.agent.id, createdBy: max.agent.id });
  });

  it('keeps a job handed to a teammate in the mode it was set up in', async () => {
    const max = await hire();
    const ada = await agents.hire(TENANT, { roleId: 'software-engineer' });
    await agents.update(TENANT, ada.agent.id, { permissionMode: 'auto' });
    const schedule = tool('schedule_job');
    const { context } = await toolContext(max, { tools: ['web'], connectors: [], mode: 'manual' });
    const job = (agentId?: string) =>
      schedule.input.parse({
        name: agentId ? 'Fact-check the investor update' : 'Check the news',
        instruction: 'Check the numbers.',
        when: { kind: 'once', at: localDateTime(clock.now() + HOUR, ZONE) },
        agentId,
        requestedByUser: false,
      });
    await schedule.run(job(ada.agent.id), context);
    await schedule.run(job(), context);
    const caps = Object.fromEntries(
      await Promise.all(
        (await jobs.list(TENANT)).map(async ({ id, agentId }) => [
          agentId,
          (await jobs.get(TENANT, id))?.scopeCap?.mode,
        ]),
      ),
    );
    // Its own job runs in the mode of its chat; the teammate's keeps Manual.
    expect(caps).toEqual({ [ada.agent.id]: 'manual', [max.agent.id]: 'auto' });
  });

  it('keeps a job edited from another chat in the mode of the chat that edited it', async () => {
    const max = await hire();
    const other = await transaction(harness.db, (tx) =>
      chat.createSession(tx, {
        tenantId: TENANT,
        projectId: max.session.projectId,
        agentId: max.agent.id,
        title: 'Other chat',
      }),
    );
    const job = await createJob(max, { kind: 'cron', cron: '0 9 * * 1' }, { sessionId: other.id });
    const update = tool('update_job');
    const { context } = await toolContext(max, { tools: ['web'], connectors: [], mode: 'manual' });
    await update.run(
      update.input.parse({ jobId: job.id, instruction: 'Summarise Linear too.', note: 'more' }),
      context,
    );
    expect((await jobs.get(TENANT, job.id))?.scopeCap?.mode).toBe('manual');
  });

  describe('notifications', () => {
    type Notify = Extract<DesktopNotice, { event: 'notify' }>;
    let notifier: Notifier;
    let posted: Notify[];
    /** The tasks whose end went out, which the notifier hears of only after the database has it. */
    let ended: Set<string>;
    let stop: () => void;
    let max: Hired;

    beforeEach(async () => {
      // Ten past the hour, so no hourly run comes due by itself while a test is at work.
      clock.advance(HOUR - (clock.now() % HOUR) + HOUR / 6);
      posted = [];
      ended = new Set();
      const { db, events } = harness;
      notifier = new Notifier({ db, clock, events, agents, chat, approvals });
      stop = notifier.start(TENANT, (notice) => {
        if (notice.event === 'notify') posted.push(notice);
      });
      events.subscribe(({ event }) => {
        if (event.type === 'task' && isFinal(event.task)) ended.add(event.task.id);
      });
      max = await hire();
    });

    afterEach(async () => {
      stop();
      await notifier.settled();
    });

    const hourly = (sessionId = max.session.id) =>
      createJob(max, { kind: 'cron', cron: '0 * * * *' }, { sessionId });
    const newChat = (title: string) =>
      transaction(harness.db, (tx) =>
        chat.createSession(tx, {
          tenantId: TENANT,
          projectId: max.session.projectId,
          agentId: max.agent.id,
          title,
        }),
      );
    /** Lets the jobs' next runs come due and end, and returns what was posted for them. */
    const nextRun = async (change: Partial<ModelState> = {}, runsDue = 1): Promise<Notify[]> => {
      Object.assign(state, { mode: 'ok', nothingNew: undefined, says: undefined }, change);
      const before = posted.length;
      const endedBefore = ended.size;
      await advance(HOUR);
      await expect.poll(() => ended.size, { timeout: 5000 }).toBe(endedBefore + runsDue);
      await notifier.settled();
      return posted.slice(before);
    };

    /** The user writes, and the agent answers. */
    const reply = async (content: string) => {
      const sent = await service.send(TENANT, max.session.id, { content, attachments: [] });
      await expect.poll(() => ended.has(sent.reply.taskId ?? ''), { timeout: 5000 }).toBe(true);
      await notifier.settled();
    };
    const turnOffFinished = () => {
      const { types } = DEFAULT_NOTIFICATION_SETTINGS;
      const settings = { ...DEFAULT_NOTIFICATION_SETTINGS, types: { ...types, finished: false } };
      return notifier.setSettings(TENANT, settings);
    };

    it('sums up the unread runs of a chat in one notification, and alerts for the first', async () => {
      await hourly();
      expect(await nextRun({ says: 'First email from Acme' })).toEqual([
        expect.objectContaining({
          id: `chat:${max.session.id}`,
          type: 'scheduled',
          body: 'First email from Acme',
          quiet: false,
        }),
      ]);
      for (const says of ['Second', 'Third', 'Fourth']) await nextRun({ says });
      const [fifth] = await nextRun({ says: 'Two new emails\n\nNeither is urgent.' });
      const [latest] = (await runPosts(max.session.id)).slice(-1);
      expect(fifth).toMatchObject({
        id: `chat:${max.session.id}`,
        focusId: latest?.id,
        quiet: true,
      });
      expect(fifth?.body.split('\n')).toEqual([
        '5 new updates',
        'Latest: Two new emails',
        expect.stringMatching(/^Earlier: Fourth \(.+\)$/),
        expect.stringMatching(/^Earlier: Third \(.+\)$/),
      ]);
      expect(posted.map(({ quiet }) => quiet)).toEqual([false, true, true, true, true]);
    });

    it('starts again from one, with an alert, once the chat was opened', async () => {
      await hourly();
      await nextRun({ says: 'First' });
      await nextRun({ says: 'Second' });
      await chat.markSeen(TENANT, max.session.id);
      expect(await nextRun({ says: 'Third' })).toMatchObject([{ body: 'Third', quiet: false }]);
      expect(await nextRun({ says: 'Fourth' })).toMatchObject([
        { body: expect.stringMatching(/^2 new updates\nLatest: Fourth\nEarlier: Third/) },
      ]);
    });

    it('still knows what is unread after the engine restarts', async () => {
      await notifier.setSettings(TENANT, { ...DEFAULT_NOTIFICATION_SETTINGS, sound: true });
      await hourly();
      expect(await nextRun({ says: 'First' })).toMatchObject([{ sound: true, quiet: false }]);
      posted = [];
      const { db, events } = harness;
      const restarted = new Notifier({ db, clock, events, agents, chat, approvals });
      const after: DesktopNotice[] = [];
      const stopRestarted = restarted.start(TENANT, (notice) => after.push(notice));
      await nextRun({ says: 'Second' });
      stopRestarted();
      await restarted.settled();
      expect(after.filter(({ event }) => event === 'notify')).toMatchObject([
        { body: expect.stringContaining('2 new updates'), sound: false, quiet: true },
      ]);
    });

    it('posts a run that found nothing new and marks its chat unread, without notifying', async () => {
      await hourly();
      expect(await nextRun({ says: 'No new emails.', nothingNew: true })).toEqual([]);
      const [post] = await runPosts(max.session.id);
      expect(post).toMatchObject({ content: 'No new emails.', status: 'complete' });
      expect((await chat.getSession(TENANT, max.session.id))?.unread).toBe(true);
      // Nor does it count: the first with news alerts, and the next makes two.
      expect(await nextRun({ says: 'First' })).toMatchObject([{ body: 'First', quiet: false }]);
      expect(await nextRun({ nothingNew: true })).toEqual([]);
      const [second] = await nextRun({ says: 'Second' });
      expect(second?.body).toMatch(/^2 new updates\nLatest: Second\nEarlier: First/);
    });

    it('sums up a teammate’s answer rather than the reply that waited for it', async () => {
      await hourly();
      await nextRun({ says: 'First' });
      const [second] = await runTasks().then((tasks) => tasks.slice(-1));
      await transaction(harness.db, (tx) =>
        chat.insertMessage(tx, {
          tenantId: TENANT,
          sessionId: max.session.id,
          author: 'agent',
          agentId: max.agent.id,
          taskId: second?.id ?? null,
          replyTo: null,
          content: 'Bea says: it shipped',
          attachments: [],
          status: 'complete',
        }),
      );
      const [notice] = await nextRun({ says: 'Second' });
      expect(notice?.body).toMatch(/^2 new updates\nLatest: Second\nEarlier: Bea says: it shipped/);
    });

    it('starts again from one when the user writes, also after the clock was set back', async () => {
      await turnOffFinished();
      await hourly();
      await nextRun({ says: 'First' });
      // News can put a chat ahead of the clock: by a moment, or more once the clock is set back.
      const ahead = clock.now() + 3 * HOUR;
      await harness.db.kysely
        .updateTable('sessions')
        .set({ updated_at: ahead })
        .where('id', '=', max.session.id)
        .execute();
      await harness.db.kysely
        .updateTable('messages')
        .set({ news_at: ahead })
        .where('news_at', 'is not', null)
        .execute();
      await nextRun({ says: 'Second' });
      await reply('Thanks');
      expect(await nextRun({ says: 'Third' })).toMatchObject([{ body: 'Third', quiet: false }]);
    });

    it('alerts for every failed run, apart from the updates', async () => {
      const job = await hourly();
      await nextRun({ says: 'First' });
      const failures: Notify[] = [];
      for (let count = 0; count < 3; count++) {
        // Paused while it runs, a job's failed run isn't tried again: it failed for good.
        state.beforeCall = async () => {
          await harness.db.kysely
            .updateTable('scheduled_jobs')
            .set({ status: 'paused' })
            .where('id', '=', job.id)
            .execute();
        };
        failures.push(...(await nextRun({ mode: 'broken' })));
        state.beforeCall = undefined;
        await harness.db.kysely
          .updateTable('scheduled_jobs')
          .set({ status: 'active' })
          .where('id', '=', job.id)
          .execute();
      }
      expect(failures).toMatchObject(
        Array(3).fill({ type: 'error', urgency: 'time-sensitive', quiet: false }),
      );
      const ids = failures.map(({ id }) => id);
      expect(new Set(ids).size).toBe(3);
      // A run that works again leaves them alone, and doesn't count them.
      const [next] = await nextRun({ says: 'Second' });
      expect(ids).not.toContain(next?.id);
      expect(next).toMatchObject({ body: expect.stringContaining('2 new updates'), quiet: true });
    });

    it('keeps the updates of each chat apart', async () => {
      const other = await newChat('Other');
      await hourly();
      await hourly(other.id);
      const first = await nextRun({}, 2);
      expect(new Set(first.map(({ id }) => id))).toEqual(
        new Set([`chat:${max.session.id}`, `chat:${other.id}`]),
      );
      expect(first.map(({ quiet }) => quiet)).toEqual([false, false]);
    });

    it('counts replies too, unless the user turned those off', async () => {
      await turnOffFinished();
      await reply('Hi');
      expect(posted).toEqual([]);
      await hourly();
      expect(await nextRun({ says: 'First' })).toMatchObject([{ body: 'First', quiet: false }]);
      await notifier.setSettings(TENANT, DEFAULT_NOTIFICATION_SETTINGS);
      const [second] = await nextRun({ says: 'Second' });
      expect(second?.body).toContain('3 new updates');
    });
  });
});
