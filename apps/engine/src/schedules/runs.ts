import type { PermissionMode } from '@tippi/protocol';
import { z } from 'zod';
import type { AgentStore } from '../agents/agent-store.js';
import type { ChatStore } from '../chat/chat-store.js';
import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';
import { type Tx, transaction } from '../db/transaction.js';
import { newId } from '../ids.js';
import { log } from '../log.js';
import { modeFor } from '../permissions/modes.js';
import type { ProjectStore } from '../projects/project-store.js';
import type { Job } from '../queue/job.js';
import type { Queue } from '../queue/queue.js';
import type { JobContext } from '../queue/worker.js';
import { narrowScope } from '../tasks/limits.js';
import { isFinal, type StoredTask, type TaskStore } from '../tasks/task-store.js';
import {
  FirePayload,
  type JobChange,
  type JobStore,
  type StoredJob,
  type StoredLastRun,
} from './job-store.js';
import { postRun, type RunStart, updateRunPart } from './run-messages.js';

export const SCHEDULED_RUN = 'scheduled-run';
export const RETRY_JOB = 'retry';

/** Tries per run, the wait between them, and how late a run may start and still be on time. */
export const RUN_ATTEMPTS = 3;
export const RETRY_AFTER_MS = 60_000;
export const LATE_AFTER_MS = 2 * 60_000;

export const RunInput = z.object({
  replyId: z.string(),
  scheduledJobId: z.string(),
  attempt: z.number().int().positive(),
  attempts: z.number().int().positive(),
});
export type RunInput = z.infer<typeof RunInput>;

const RetryPayload = z.object({
  scheduledJobId: z.string(),
  messageId: z.string(),
  attempt: z.number().int().positive(),
});

const Failure = z.object({ error: z.string() });

const LOST = 'This run could not start because of an error in tippi.';
const NOT_REPEATED = 'It was not tried again, as it had already acted outside tippi.';

export interface RunsDeps {
  db: Db;
  clock: Clock;
  queue: Queue;
  tasks: TaskStore;
  chat: ChatStore;
  agents: AgentStore;
  jobs: JobStore;
  projects: Pick<ProjectStore, 'agentOn' | 'row'>;
}

/**
 * Fires scheduled jobs and settles their runs. Each run is a task that writes into one message
 * in the job's chat; a failed run is tried again a minute later, up to three tries in all.
 */
export class Runs {
  constructor(private readonly deps: RunsDeps) {}

  /** The queue job for a due run: start it, skip it, or notice the job changed since. */
  readonly fire = async (queued: Job, context: JobContext): Promise<void> => {
    const { scheduledJobId, dueAt } = FirePayload.parse(queued.payload);
    await context.complete(async (tx) => {
      const job = await this.deps.jobs.lock(tx, queued.tenantId, scheduledJobId);
      if (job?.status !== 'active' || job.nextRunAt !== dueAt) {
        // Moved while this was leased: the change could not queue its run, so it is queued now.
        if (job?.status === 'active') await this.deps.jobs.reschedule(tx, job);
        return;
      }
      if ((await this.deps.projects.row(job.tenantId, job.projectId, tx)).archived_at !== null) {
        // Archived meanwhile, as archiving pauses only the jobs there then: paused the same way,
        // it runs again once the project is unarchived.
        await this.deps.jobs.update(tx, job, {
          status: 'paused',
          nextRunAt: null,
          pausedByArchive: true,
        });
        return;
      }
      if (!(await this.deps.chat.getSession(job.tenantId, job.sessionId, tx))) {
        // It outlived its chat, as one an agent set up while the chat was deleted: it goes too,
        // alone, as other jobs of the chat may be firing beside it.
        await this.deps.jobs.update(tx, job, { status: 'deleted', nextRunAt: null });
        return;
      }
      const now = this.deps.clock.now();
      const late = now - dueAt > LATE_AFTER_MS;
      // Never once per missed time: the next run is the first one after now.
      const nextRunAt = this.deps.jobs.nextAfter(job, Math.max(now, dueAt));
      const start: RunStart = { dueAt, late, manual: false, nextRunAt };
      let change: JobChange;
      if (await this.inClosedChat(tx, job)) {
        // Nothing is posted in an archived chat; a one-time job is over.
        change = job.rule.kind === 'once' ? { status: 'finished' } : {};
      } else if (late && job.ifMissed === 'skip') {
        change = { lastRun: await this.#postSkipped(tx, job, start, 'missed') };
      } else if (await this.running(tx, job)) {
        // The run still going stays the job's latest; this one is only noted in the chat.
        await this.#postSkipped(tx, job, start, 'overlap');
        change = {};
      } else {
        change = await this.#startRun(tx, job, start, 1);
      }
      // A one-time job is finished once its run is, or straight away if it did not start.
      const over = change.lastRun != null && change.lastRun.state !== 'started';
      await this.deps.jobs.update(tx, job, {
        ...change,
        nextRunAt,
        ...(job.rule.kind === 'once' && over && { status: 'finished' }),
      });
    });
  };

  /** The queue job for a run's next try, a minute after the last one failed. */
  readonly retry = async (queued: Job, context: JobContext): Promise<void> => {
    const { scheduledJobId, messageId, attempt } = RetryPayload.parse(queued.payload);
    await context.complete(async (tx) => {
      const job = await this.deps.jobs.lock(tx, queued.tenantId, scheduledJobId);
      if (!job || job.lastRun?.messageId !== messageId || job.lastRun.state !== 'retrying') return;
      const change =
        job.status === 'deleted' || job.status === 'paused' || (await this.inClosedChat(tx, job))
          ? await this.#settle(tx, job, { state: 'stopped', error: null })
          : await this.#startRun(tx, job, undefined, attempt, messageId);
      await this.deps.jobs.update(tx, job, change);
    });
  };

  /** A fire or retry queue job that failed for good: the run failed, and the schedule goes on. */
  readonly lost = async (queued: Job): Promise<void> => {
    await transaction(this.deps.db, async (tx) => {
      if (queued.kind === RETRY_JOB) {
        const { scheduledJobId, messageId } = RetryPayload.parse(queued.payload);
        const job = await this.deps.jobs.lock(tx, queued.tenantId, scheduledJobId);
        if (!job || job.lastRun?.messageId !== messageId || job.lastRun.state !== 'retrying')
          return;
        const failed = { state: 'failed', error: LOST } as const;
        await this.deps.jobs.update(tx, job, await this.#settle(tx, job, failed));
        return;
      }
      const { scheduledJobId, dueAt } = FirePayload.parse(queued.payload);
      const job = await this.deps.jobs.lock(tx, queued.tenantId, scheduledJobId);
      if (job?.status !== 'active' || job.nextRunAt !== dueAt) return;
      const nextRunAt = this.deps.jobs.nextAfter(job, Math.max(this.deps.clock.now(), dueAt));
      await this.deps.jobs.update(tx, job, {
        nextRunAt,
        lastRun: {
          messageId: newId(),
          state: 'failed',
          late: false,
          dueAt,
          startedAt: null,
          error: LOST,
        },
        ...(nextRunAt === null && { status: 'finished' }),
      });
    });
  };

  /**
   * An archived chat takes no new runs; one already going finishes. Nor does a deleted one, should
   * a job outlive it; such a job is deleted when it is next due.
   */
  async inClosedChat(tx: Tx, job: StoredJob): Promise<boolean> {
    const session = await this.deps.chat.getSession(job.tenantId, job.sessionId, tx);
    return session === undefined || session.archivedAt !== null;
  }

  /** A run the user asked for. The job's next scheduled run stays as it was. */
  async startNow(tx: Tx, job: StoredJob): Promise<JobChange> {
    const now = this.deps.clock.now();
    const start: RunStart = { dueAt: now, late: false, manual: true, nextRunAt: job.nextRunAt };
    return this.#startRun(tx, job, start, 1);
  }

  /**
   * Called as a run's task ends: try again, or record how it went. A try to be repeated is
   * returned marked so, and its failure is not reported yet.
   */
  readonly ended = async (tx: Tx, task: StoredTask): Promise<StoredTask | undefined> => {
    const input = RunInput.parse(task.input);
    const job = await this.deps.jobs.lock(tx, task.tenantId, input.scheduledJobId);
    if (!job || job.runTaskId !== task.id) return;
    const error =
      task.state === 'expired'
        ? 'It ran out of time.'
        : (Failure.safeParse(task.result).data?.error ?? null);
    const failed = task.state === 'failed' || task.state === 'expired';
    const stillWanted = job.status === 'active' || job.status === 'finished';
    const triesLeft = failed && input.attempt < input.attempts && stillWanted;
    // A try that already sent, posted or changed something outside tippi is not repeated.
    const actedOutside = triesLeft && (await this.#actedOutside(tx, task.id));
    if (triesLeft && !actedOutside) {
      const retryAt = this.deps.clock.now() + RETRY_AFTER_MS;
      await this.deps.queue.enqueue(tx, {
        tenantId: task.tenantId,
        lane: 'system',
        kind: RETRY_JOB,
        agentId: job.agentId,
        runAt: retryAt,
        dedupeKey: `schedule-retry:${input.replyId}`,
        payload: {
          scheduledJobId: job.id,
          messageId: input.replyId,
          attempt: input.attempt + 1,
        },
      });
      await updateRunPart(this.deps.chat, tx, task.tenantId, input.replyId, { retryAt, error });
      if (job.lastRun) {
        await this.deps.jobs.update(tx, job, {
          lastRun: { ...job.lastRun, state: 'retrying', error },
        });
      }
      return this.deps.tasks.update(tx, task, {
        result: { error: error ?? 'It failed.', retrying: true },
      });
    }
    const state = task.state === 'done' ? 'finished' : failed ? 'failed' : 'stopped';
    const runError =
      state !== 'failed' ? null : actedOutside ? `${error ?? 'It failed.'} ${NOT_REPEATED}` : error;
    await this.deps.jobs.update(tx, job, await this.#settle(tx, job, { state, error: runError }));
  };

  async #actedOutside(tx: Tx, taskId: string): Promise<boolean> {
    const effect = await tx.db
      .selectFrom('side_effects')
      .select('id')
      .where('task_id', '=', taskId)
      .executeTakeFirst();
    return effect !== undefined;
  }

  /** Whether the job's latest run is still going. */
  async running(tx: Tx, job: StoredJob): Promise<boolean> {
    if (job.lastRun?.state === 'retrying') return true;
    if (!job.runTaskId) return false;
    const task = await this.deps.tasks.get(job.tenantId, job.runTaskId, tx);
    return task !== undefined && !isFinal(task);
  }

  /**
   * Start a run: post its message in the job's chat and create the task that writes it. A retry
   * passes the message to write into again, and keeps the header it already has. Returns the
   * job's change, for the caller to make with its own.
   */
  async #startRun(
    tx: Tx,
    job: StoredJob,
    start: RunStart | undefined,
    attempt: number,
    retryOf?: string,
  ): Promise<JobChange> {
    const { chat, tasks, agents } = this.deps;
    const now = this.deps.clock.now();
    const agent = await agents.get(job.tenantId, job.agentId, tx);
    const replyId = retryOf ?? newId();
    const attempts = RUN_ATTEMPTS;
    const input: RunInput = { replyId, scheduledJobId: job.id, attempt, attempts };
    let why: string | undefined;
    if (!agent) why = 'no longer hired';
    else if (agent.status !== 'active') why = 'paused';
    else if (!(await this.deps.projects.agentOn(job.tenantId, job.projectId, agent.id, tx))) {
      why = 'switched off in this project';
    }
    if (!agent || why) {
      const error = `${agent?.name ?? 'The agent'} is ${why}, so this run did not start.`;
      if (start) {
        const run = { ...start, startedAt: null, error };
        await postRun(chat, tx, job, { id: replyId, taskId: null, attempts, run });
      } else {
        await updateRunPart(chat, tx, job.tenantId, replyId, { retryAt: null, error });
      }
      return this.#settle(tx, job, { state: 'failed', error }, replyId, start);
    }
    const scope = job.scopeCap ? narrowScope(job.scopeCap, agent.access) : agent.access;
    const task = await tasks.create(tx, {
      tenantId: job.tenantId,
      kind: SCHEDULED_RUN,
      input,
      goal: `Scheduled run: ${job.name.slice(0, 200)}`,
      doneWhen: 'The result is posted in the chat',
      trigger: { kind: 'schedule', ref: job.id },
      owner: 'user',
      scope: {
        tools: scope.tools,
        connectors: scope.connectors,
        mode: await runMode(chat, tx, job, agent.permissionMode),
      },
      budget: {},
      agentId: agent.id,
      projectId: job.projectId,
      sessionId: job.sessionId,
    });
    if (start) {
      const run = { ...start, startedAt: now, error: null };
      await postRun(chat, tx, job, { id: replyId, taskId: task.id, attempts, run });
    } else {
      await chat.updateMessage(tx, job.tenantId, replyId, {
        content: '',
        status: 'streaming',
        taskId: task.id,
        attachments: [],
      });
      await updateRunPart(chat, tx, job.tenantId, replyId, {
        attempt,
        retryAt: null,
        error: null,
      });
    }
    log.info('schedule.run_started', { scheduledJobId: job.id, taskId: task.id, attempt });
    return {
      runTaskId: task.id,
      lastRun: {
        messageId: replyId,
        state: 'started',
        late: start?.late ?? job.lastRun?.late ?? false,
        dueAt: start?.dueAt ?? job.lastRun?.dueAt ?? now,
        startedAt: start ? now : (job.lastRun?.startedAt ?? now),
        error: null,
      },
    };
  }

  async #postSkipped(
    tx: Tx,
    job: StoredJob,
    start: RunStart,
    reason: 'missed' | 'overlap',
  ): Promise<StoredLastRun> {
    const id = newId();
    await postRun(this.deps.chat, tx, job, {
      id,
      taskId: null,
      attempts: RUN_ATTEMPTS,
      run: { ...start, startedAt: null, error: null },
      skipped: reason,
    });
    return {
      messageId: id,
      state: 'skipped',
      late: start.late,
      dueAt: start.dueAt,
      startedAt: null,
      error: null,
    };
  }

  /** A run's end, on its header now and as the job's change; a one-time job is then finished. */
  async #settle(
    tx: Tx,
    job: StoredJob,
    outcome: { state: 'finished' | 'failed' | 'stopped'; error: string | null },
    messageId = job.lastRun?.messageId,
    start?: RunStart,
  ): Promise<JobChange> {
    const now = this.deps.clock.now();
    if (messageId) {
      await updateRunPart(this.deps.chat, tx, job.tenantId, messageId, {
        finishedAt: now,
        retryAt: null,
        error: outcome.error,
      });
    }
    const lastRun: StoredLastRun = {
      messageId: messageId ?? newId(),
      late: start?.late ?? job.lastRun?.late ?? false,
      dueAt: start?.dueAt ?? job.lastRun?.dueAt ?? now,
      startedAt: start ? null : (job.lastRun?.startedAt ?? null),
      ...outcome,
    };
    const finished = job.rule.kind === 'once' && job.status === 'active' && job.nextRunAt === null;
    return { lastRun, ...(finished && { status: 'finished' as const }) };
  }
}

/**
 * A run's mode: its chat's, never laxer than its cap. A job done by an agent other than the one the
 * chat had when the job was set up runs in the stricter of the chat's mode and the doer's own, as
 * delegated work does, whoever asked for it. So assigning the chat to another agent never loosens
 * how its jobs run.
 */
async function runMode(
  chat: ChatStore,
  tx: Tx,
  job: StoredJob,
  agentMode: PermissionMode | null,
): Promise<PermissionMode> {
  const { tenantId, sessionId, agentId } = job;
  const chatMode = await modeFor(tx.db, tenantId, { sessionId, agentMode });
  if (job.scopeCap?.mode === 'manual' || chatMode === 'manual') return 'manual';
  const since = await chat.assignedSince(tenantId, sessionId, job.id, tx);
  const setUpWith = since?.from ?? (await chat.getSession(tenantId, sessionId, tx))?.agentId;
  return setUpWith === agentId
    ? chatMode
    : modeFor(tx.db, tenantId, { sessionId: null, agentMode });
}
