import type { Scope, UpdateScheduledJob } from '@tippi/protocol';
import type { AgentStore } from '../agents/agent-store.js';
import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';
import { type Tx, transaction } from '../db/transaction.js';
import { narrowScope } from '../tasks/limits.js';
import type { JobStore, StoredJob } from './job-store.js';
import { checkRule } from './rule.js';
import type { Runs } from './runs.js';

export class ScheduledJobError extends Error {
  constructor(
    message: string,
    readonly code: 'not-found' | 'conflict' | 'invalid',
  ) {
    super(message);
    this.name = 'ScheduledJobError';
  }
}

export interface SchedulerDeps {
  db: Db;
  clock: Clock;
  agents: AgentStore;
  jobs: JobStore;
  runs: Runs;
}

/** What the user and agents do to a job: run it now, pause, resume, delete, edit. */
export class Scheduler {
  constructor(private readonly deps: SchedulerDeps) {}

  /**
   * Run a job now, outside its schedule. Its next scheduled run stays as it was. A tool call
   * passes its key, so the same call replayed after a crash starts nothing.
   */
  async runNow(tenantId: string, id: string, key?: string): Promise<void> {
    await transaction(this.deps.db, async (tx) => {
      const job = await this.#lockOrThrow(tx, tenantId, id);
      if (job.status === 'deleted') throw new ScheduledJobError('This job was deleted', 'conflict');
      if (key !== undefined && job.runNowKey === key) return;
      if (await this.deps.runs.inClosedChat(tx, job)) {
        throw new ScheduledJobError('This job’s chat is archived', 'conflict');
      }
      if (await this.deps.runs.running(tx, job)) {
        throw new ScheduledJobError('This job is running now', 'conflict');
      }
      await this.deps.jobs.update(tx, job, {
        ...(await this.deps.runs.startNow(tx, job)),
        ...(key !== undefined && { runNowKey: key }),
      });
    });
  }

  async pause(tenantId: string, id: string): Promise<void> {
    await this.#change(tenantId, id, (job) => {
      if (job.status !== 'active')
        throw new ScheduledJobError('Only an active job can pause', 'conflict');
      return { status: 'paused', nextRunAt: null };
    });
  }

  /** Resume a paused job, or bring back a deleted one as it was (Undo). */
  async resume(tenantId: string, id: string): Promise<void> {
    await this.#change(tenantId, id, (job) => {
      if (job.status !== 'paused' && job.status !== 'deleted') {
        throw new ScheduledJobError('This job is not paused or deleted', 'conflict');
      }
      if (job.status === 'deleted' && job.deletedFrom === 'paused') {
        return { status: 'paused', nextRunAt: null, deletedFrom: null };
      }
      return { ...this.#activate(job), deletedFrom: null };
    });
  }

  async remove(tenantId: string, id: string): Promise<void> {
    await this.#change(tenantId, id, (job) =>
      job.status === 'deleted'
        ? {}
        : { status: 'deleted', nextRunAt: null, deletedFrom: job.status },
    );
  }

  /**
   * Change a job. Moving it to another agent is the user's choice, so it then runs with that
   * agent's own access rather than within whoever set it up.
   */
  async edit(
    tenantId: string,
    id: string,
    change: UpdateScheduledJob,
    by: { agentId: string; scope: Scope } | 'user',
  ): Promise<void> {
    await transaction(this.deps.db, async (tx) => {
      const job = await this.#lockOrThrow(tx, tenantId, id);
      if (job.status === 'deleted') throw new ScheduledJobError('This job was deleted', 'conflict');
      const moved = change.agentId !== undefined && change.agentId !== job.agentId;
      if (change.agentId && moved) {
        const agent = await this.deps.agents.get(tenantId, change.agentId, tx);
        if (agent?.status !== 'active' || agent.workspaceId !== job.workspaceId) {
          throw new ScheduledJobError('That agent is not on this team', 'invalid');
        }
      }
      // An agent that changes what a run does or who does it caps it at its own access. A scope with
      // no mode counts as Manual; a cap stored before modes existed limits nothing.
      const reworked = by !== 'user' && (moved || change.instruction !== undefined);
      const edited: StoredJob = {
        ...job,
        ...change,
        scopeCap: reworked
          ? {
              ...narrowScope(by.scope, job.scopeCap ?? by.scope),
              mode: by.scope.mode !== 'auto' || job.scopeCap?.mode === 'manual' ? 'manual' : 'auto',
            }
          : by === 'user' && moved
            ? null
            : job.scopeCap,
      };
      const now = this.deps.clock.now();
      const timing = change.rule !== undefined || change.timeZone !== undefined;
      if (timing) {
        try {
          checkRule(edited.rule, this.deps.jobs.zoneOf(edited), now);
        } catch (error) {
          throw new ScheduledJobError(
            error instanceof Error ? error.message : 'Invalid',
            'invalid',
          );
        }
      }
      await this.deps.jobs.update(tx, job, {
        ...change,
        scopeCap: edited.scopeCap,
        ...(timing && job.status !== 'paused' && this.#activate(edited)),
      });
    });
  }

  /** The machine moved zones: jobs that follow it move with it. */
  async rezone(): Promise<void> {
    await transaction(this.deps.db, async (tx) => {
      const now = this.deps.clock.now();
      for (const job of await this.deps.jobs.floating(tx)) {
        // A run already due fires late as usual: moving it would drop it.
        if (job.nextRunAt !== null && job.nextRunAt <= now) continue;
        await this.deps.jobs.update(tx, job, { nextRunAt: this.deps.jobs.nextAfter(job, now) });
      }
    });
  }

  /** Active again, with its next run worked out from now. A missed one-time run is due now. */
  #activate(job: StoredJob): Pick<StoredJob, 'status' | 'nextRunAt'> {
    const now = this.deps.clock.now();
    const next =
      job.rule.kind === 'once' && job.lastRun === null
        ? job.rule.at
        : this.deps.jobs.nextAfter(job, now);
    return next === null
      ? { status: 'finished', nextRunAt: null }
      : { status: 'active', nextRunAt: next };
  }

  async #change(
    tenantId: string,
    id: string,
    change: (job: StoredJob) => Partial<StoredJob>,
  ): Promise<void> {
    await transaction(this.deps.db, async (tx) => {
      const job = await this.#lockOrThrow(tx, tenantId, id);
      await this.deps.jobs.update(tx, job, change(job));
    });
  }

  async #lockOrThrow(tx: Tx, tenantId: string, id: string): Promise<StoredJob> {
    const job = await this.deps.jobs.lock(tx, tenantId, id);
    if (!job) throw new ScheduledJobError('Scheduled job not found', 'not-found');
    return job;
  }
}
