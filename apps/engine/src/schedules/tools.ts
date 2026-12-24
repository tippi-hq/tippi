import type { MessagePart, ScheduledJob, ScheduleRule } from '@tippi/protocol';
import { z } from 'zod';
import type { AgentStore } from '../agents/agent-store.js';
import type { ChatStore } from '../chat/chat-store.js';
import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';
import { type Tx, transaction } from '../db/transaction.js';
import { COMPUTER } from '../platform.js';
import type { ProjectStore } from '../projects/project-store.js';
import { actionKey } from '../tasks/release-gate.js';
import type { TaskStore } from '../tasks/task-store.js';
import { teamSettings } from '../team/settings.js';
import { defineTool, type EngineTool, SELF_GROUP, type ToolContext } from '../tools/tool.js';
import type { JobStore, StoredJob } from './job-store.js';
import { atLocal, checkRule, LOCAL_DATE_TIME, localDateTime } from './rule.js';
import type { Scheduler } from './scheduler.js';

export interface ScheduleToolDeps {
  projects: Pick<ProjectStore, 'agentOn' | 'row'>;
  db: Db;
  clock: Clock;
  jobs: JobStore;
  scheduler: Pick<Scheduler, 'edit' | 'pause' | 'resume' | 'remove' | 'runNow'>;
  chat: ChatStore;
  agents: AgentStore;
  tasks: TaskStore;
}

const When = z
  .discriminatedUnion('kind', [
    z.object({
      kind: z.literal('once'),
      at: z
        .string()
        .regex(LOCAL_DATE_TIME)
        .describe(
          `Date and time as the job’s clock shows it, with no offset, e.g. 2026-12-18T09:00. That clock is this ${COMPUTER}’s unless timeZone names another.`,
        ),
    }),
    z.object({
      kind: z.literal('repeat'),
      cron: z
        .string()
        .describe(
          'Five fields: minute hour day-of-month month day-of-week. "0 9 * * 1" is Mondays at 9:00, "30 8 * * 1-5" weekdays at 8:30, "0 10 1 * *" the 1st of each month at 10:00.',
        ),
    }),
  ])
  .describe('When it runs, in the job’s zone');

const TimeZoneInput = z
  .string()
  .nullable()
  .describe(
    `An IANA zone, only when the user names a place or zone ("3pm New York time"). Otherwise null: the job follows this ${COMPUTER}’s zone wherever the user is. Never ask the user for their time zone.`,
  );

const JobId = z.string().describe('From list_jobs, or the job named in the chat');

/** `zone` is the clock the times are on: the job's pinned zone, or this Mac's. */
function ruleOf(when: z.infer<typeof When>, zone: string): ScheduleRule {
  return when.kind === 'once'
    ? { kind: 'once', at: atLocal(when.at, zone) }
    : { kind: 'cron', cron: when.cron.trim() };
}

function agentOf(context: ToolContext): string {
  if (!context.agentId) throw new Error('Only an agent can do this');
  return context.agentId;
}

/** What the model reads back about a job: facts on the job's clock, never the card's wording. */
function summary(job: ScheduledJob, zone: string) {
  const local = (at: number) => localDateTime(at, zone);
  return {
    jobId: job.id,
    name: job.name,
    agentId: job.agentId,
    instruction: job.instruction,
    rule: job.rule.kind === 'once' ? { at: local(job.rule.at) } : job.rule,
    timeZone: job.timeZone ?? `this ${COMPUTER}’s zone (${zone})`,
    ifMissed: job.ifMissed,
    status: job.status,
    nextRuns: job.nextRuns.map(local),
    lastRun: job.lastRun && { state: job.lastRun.state, late: job.lastRun.late },
  };
}

/**
 * Scheduled jobs from chat (TP-248): set one up, change it, run it now, pause, delete, and show
 * the jobs as cards and lists. There is no approval step: the card shows in the chat at once.
 */
export function scheduleTools(deps: ScheduleToolDeps): EngineTool[] {
  const postIn = async (tx: Tx, context: ToolContext, part: MessagePart) => {
    const { sessionId } = context;
    if (!sessionId) return;
    await deps.chat.insertMessage(tx, {
      tenantId: context.tenantId,
      sessionId,
      author: 'agent',
      agentId: context.agentId,
      taskId: null,
      replyTo: null,
      content: '',
      attachments: [],
      status: 'complete',
      parts: [part],
    });
  };
  const post = (context: ToolContext, part: MessagePart) =>
    transaction(deps.db, (tx) => postIn(tx, context, part));

  const read = (job: ScheduledJob) => summary(job, deps.jobs.zoneOf(job));

  /** Agents see and act on the jobs of the project they work in, never another's. */
  const view = async (context: ToolContext, id: string) => {
    const job = await deps.jobs.view(context.tenantId, id);
    if (!job || job.projectId !== context.projectId) {
      throw new Error('No such job. Use list_jobs to find it.');
    }
    return job;
  };

  /** An agent may change jobs it does or set up, and any job of the chat it is in. */
  const ownJob = async (context: ToolContext, id: string): Promise<StoredJob> => {
    const self = agentOf(context);
    const job = await deps.jobs.get(context.tenantId, id);
    const mine =
      job?.projectId === context.projectId &&
      (job.agentId === self || job.createdBy === self || job.sessionId === context.sessionId);
    if (!job || !mine || job.status === 'deleted') {
      throw new Error('No such job here. Use list_jobs to find it.');
    }
    return job;
  };

  /** The cap on what runs of a job, done by `doer` and posting in `sessionId`, may use. */
  const taskScope = async (context: ToolContext, job: { doer: string; sessionId: string }) => {
    const task = await deps.tasks.get(context.tenantId, context.taskId);
    if (!task) throw new Error('This tool needs a task');
    // Runs take the mode of the job's chat or its doer, so work handed down from another task, to a
    // teammate, or from another chat keeps the mode it was set up in; `auto` in a cap limits nothing.
    const handed =
      task.parentId !== null ||
      job.doer !== agentOf(context) ||
      job.sessionId !== context.sessionId;
    const mode = handed ? (task.scope.mode ?? 'manual') : 'auto';
    return { tools: task.scope.tools, connectors: task.scope.connectors, mode };
  };

  return [
    defineTool({
      name: 'schedule_job',
      group: SELF_GROUP,
      description:
        'Set up work that runs later, once or on repeat: "tomorrow at 9, check the deploy", "every Monday at 9, summarise GitHub". Ask first about anything vague, such as the time of "every morning". It is set up at once, without approval, and a card with it shows in this chat; every run posts here. Also for your own follow-ups, e.g. "in 3 days, follow up if there is no reply".',
      input: z.object({
        name: z.string().trim().min(1).max(80).describe('Short, e.g. "Weekly GitHub summary"'),
        instruction: z
          .string()
          .trim()
          .min(1)
          .max(4000)
          .describe('What to do on each run, in full, as you would brief yourself'),
        when: When,
        timeZone: TimeZoneInput.default(null),
        ifMissed: z
          .enum(['run', 'skip'])
          .default('run')
          .describe(
            `If the ${COMPUTER} was asleep at run time: run late (default) or skip that run`,
          ),
        agentId: z
          .string()
          .optional()
          .describe('The teammate who does it, from list_team. Leave out to do it yourself.'),
        requestedByUser: z
          .boolean()
          .describe('True when the user asked for this job; false when it is your own idea'),
      }),
      label: ({ name }) => `Scheduling ${name.slice(0, 60)}`,
      async run(input, context) {
        const self = agentOf(context);
        const { sessionId, projectId } = context;
        if (!sessionId || !projectId) throw new Error('Jobs are set up from a chat');
        const owner = input.agentId ?? self;
        if (owner !== self) {
          if (!(await teamSettings(deps.db, context.tenantId)).askEachOther) {
            throw new Error('The user has turned off agents asking each other for help.');
          }
          const agent = await deps.agents.get(context.tenantId, owner);
          if (
            agent?.status !== 'active' ||
            !(await deps.projects.agentOn(context.tenantId, projectId, agent.id))
          ) {
            throw new Error('No such teammate. Use list_team to see who is available.');
          }
        }
        const timeZone = input.timeZone;
        const zone = deps.jobs.zoneOf({ timeZone });
        const rule = ruleOf(input.when, zone);
        checkRule(rule, zone, deps.clock.now());
        const scopeCap = await taskScope(context, { doer: owner, sessionId });
        const sourceKey = `${context.taskId}:${actionKey('schedule_job', input)}`;
        // The card goes in with the job: a replay after a crash finds the job and posts nothing.
        const job = await transaction(deps.db, async (tx) => {
          const existing = await deps.jobs.bySourceKey(tx, sourceKey);
          if (existing) return existing;
          // Held open until the job is in, so archiving the project waits, then pauses it too.
          await deps.projects.row(context.tenantId, projectId, tx, true);
          const created = await deps.jobs.create(tx, {
            tenantId: context.tenantId,
            projectId,
            agentId: owner,
            sessionId,
            createdBy: input.requestedByUser ? null : self,
            sourceKey,
            name: input.name,
            instruction: input.instruction,
            rule,
            timeZone,
            ifMissed: input.ifMissed,
            scopeCap,
          });
          await postIn(tx, context, { type: 'job', jobId: created.id, view: 'card' });
          return created;
        });
        return {
          ...read(await view(context, job.id)),
          note: 'Its card is shown in the chat with the schedule and next runs; do not repeat them.',
        };
      },
    }),
    defineTool({
      name: 'update_job',
      group: SELF_GROUP,
      description:
        'Change a scheduled job when the user asks: its name, what it does, when it runs, its zone, what happens if a run is missed, or pause and resume it.',
      input: z.object({
        jobId: JobId,
        name: z.string().trim().min(1).max(80).optional(),
        instruction: z.string().trim().min(1).max(4000).optional(),
        when: When.optional(),
        timeZone: TimeZoneInput.optional(),
        ifMissed: z.enum(['run', 'skip']).optional(),
        status: z.enum(['active', 'paused']).optional(),
        note: z
          .string()
          .trim()
          .min(1)
          .max(120)
          .describe('What changed, in a few words, e.g. "moved to 10:00" or "if missed, skip"'),
      }),
      label: () => 'Updating a scheduled job',
      async run(input, context) {
        const job = await ownJob(context, input.jobId);
        const { jobId, when, status, note, ...rest } = input;
        const zone = deps.jobs.zoneOf({
          timeZone: input.timeZone === undefined ? job.timeZone : input.timeZone,
        });
        const change = { ...rest, ...(when && { rule: ruleOf(when, zone) }) };
        if (Object.keys(change).length > 0) {
          const scope = await taskScope(context, { doer: job.agentId, sessionId: job.sessionId });
          await deps.scheduler.edit(context.tenantId, jobId, change, {
            agentId: agentOf(context),
            scope,
          });
        }
        if (status === 'paused' && job.status === 'active') {
          await deps.scheduler.pause(context.tenantId, jobId);
        }
        if (status === 'active' && job.status === 'paused') {
          await deps.scheduler.resume(context.tenantId, jobId);
        }
        await post(context, { type: 'job', jobId, view: 'updated', note });
        return read(await view(context, jobId));
      },
    }),
    defineTool({
      name: 'delete_job',
      group: SELF_GROUP,
      description:
        'Delete a scheduled job when the user asks. Its card shows it deleted, with Undo.',
      input: z.object({ jobId: JobId }),
      label: () => 'Deleting a scheduled job',
      async run({ jobId }, context) {
        await ownJob(context, jobId);
        await deps.scheduler.remove(context.tenantId, jobId);
        await post(context, { type: 'job', jobId, view: 'card' });
        return { deleted: true };
      },
    }),
    defineTool({
      name: 'run_job_now',
      group: SELF_GROUP,
      description:
        'Run a scheduled job now, outside its schedule. The run posts in the job’s chat; its schedule stays as it is.',
      input: z.object({ jobId: JobId }),
      label: () => 'Running a scheduled job now',
      async run(input, context) {
        const { jobId } = input;
        await ownJob(context, jobId);
        const key = `${context.taskId}:${actionKey('run_job_now', input)}`;
        await deps.scheduler.runNow(context.tenantId, jobId, key);
        return { started: true };
      },
    }),
    defineTool({
      name: 'list_jobs',
      group: SELF_GROUP,
      description:
        'The scheduled jobs of the whole team in this project, or one agent’s. Set show when the user asked what is scheduled: a table of them is then shown in the chat, so say only what needs their attention.',
      input: z.object({
        agentId: z.string().optional().describe('One agent’s jobs; leave out for everyone’s'),
        finished: z
          .boolean()
          .default(false)
          .describe('Include finished jobs; only when the user asks for them'),
        show: z.boolean().describe('Show the user a table of the jobs in the chat'),
      }),
      label: () => 'Looking up scheduled jobs',
      async run({ agentId, finished, show }, context) {
        const { projectId } = context;
        // A task outside any project sees none, rather than every project's.
        if (!projectId) return { jobs: [] };
        const jobs = await deps.jobs.list(context.tenantId, { agentId, finished, projectId });
        if (show) await post(context, { type: 'jobs', agentId: agentId ?? null, finished });
        // Said in the result too: models given only the description still wrote the table out.
        const shown = show
          ? { shown: 'The user sees these in a table now. Do not list them again.' }
          : {};
        return { ...shown, jobs: jobs.map(read) };
      },
    }),
    defineTool({
      name: 'show_job',
      group: SELF_GROUP,
      description:
        'Show the user everything about one scheduled job (what it does, schedule, agent, apps, if missed, next and last runs) as a card in the chat.',
      input: z.object({ jobId: JobId }),
      label: () => 'Showing a scheduled job',
      async run({ jobId }, context) {
        const job = await view(context, jobId);
        await post(context, { type: 'job', jobId, view: 'details' });
        return read(job);
      },
    }),
  ];
}
