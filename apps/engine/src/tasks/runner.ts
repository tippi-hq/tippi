import {
  EMPTY_USAGE,
  type JournalEntry,
  type Stage,
  type Usage,
  type WaitReason,
} from '@tippi/protocol';
import { z } from 'zod';
import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';
import { type Tx, transaction } from '../db/transaction.js';
import type { EngineEvents } from '../events.js';
import type { Job } from '../queue/job.js';
import type { JobContext } from '../queue/worker.js';
import { appendEntry, readJournal } from './journal.js';
import { addUsage } from './limits.js';
import {
  ApprovalWait,
  createStageContext,
  EscalationError,
  type StageContext,
} from './stage-context.js';
import { type StageOutcome, stageAfterWake, transition } from './stage-machine.js';
import type { StepGate } from './step-gate.js';
import { isFinal, type StoredTask, type TaskStore, toTaskDto } from './task-store.js';

export type StageHandlers = Record<Stage, (context: StageContext) => Promise<StageOutcome>>;

export type TaskHandlers = StageHandlers & {
  /**
   * Runs in the transaction that ends a task: done, failed, expired or discarded. A kind with it
   * has no one watching, so a job that dies fails its task rather than asking the owner. Returns
   * the task if it changed it, so that is what is published.
   */
  ended?(tx: Tx, task: StoredTask): Promise<StoredTask | undefined>;
};

/** Finds the handlers for a task kind (chat, request…). */
export type HandlerRegistry = (kind: string) => TaskHandlers | undefined;

/** Whether a wait is already over, checked under the task lock before parking the task. */
export type WaitCheck = (tx: Tx, task: StoredTask, reason: WaitReason) => Promise<boolean>;

export interface TaskRunnerDeps {
  db: Db;
  clock: Clock;
  tasks: TaskStore;
  events: EngineEvents;
  handlers: HandlerRegistry;
  waitChecks?: Partial<Record<WaitReason['kind'], WaitCheck>>;
  /** Runs in the transaction in which a task ends, or stops to ask its owner or wait for a child. */
  stopped?(tx: Tx, task: StoredTask): Promise<unknown>;
  gate: StepGate;
}

const StageEnter = z.object({ pass: z.number().int().positive() });

/** Runs one stage of a task per job, then commits the outcome, the journal and the next job together. */
export class TaskRunner {
  readonly #waitChecks: Partial<Record<WaitReason['kind'], WaitCheck>>;
  /**
   * Stages running in this process, so a kill stops them at once rather than at their end, and a
   * caller can wait for them to have ended. A task can have two, as when its job is claimed
   * again after a lost lease while the first is still winding down.
   */
  readonly #running = new Map<string, Set<{ cancel: AbortController; ended: Promise<void> }>>();

  constructor(private readonly deps: TaskRunnerDeps) {
    this.#waitChecks = {
      until: async (_tx, _task, reason) => reason.kind === 'until' && reason.at <= deps.clock.now(),
      child: async (tx, task, reason) => {
        if (reason.kind !== 'child') return false;
        const child = await deps.tasks.get(task.tenantId, reason.taskId, tx);
        return child !== undefined && isFinal(child);
      },
      ...deps.waitChecks,
    };
  }

  readonly handle = async (job: Job, jobContext: JobContext): Promise<void> => {
    const taskId = job.taskId;
    if (!taskId) throw new Error(`Job ${job.id} has no task`);
    // Known from the start, so a kill while the stage is still being set up stops it too.
    const cancel = new AbortController();
    const ended = Promise.withResolvers<void>();
    const run = { cancel, ended: ended.promise };
    const runs = this.#running.get(taskId) ?? new Set();
    this.#running.set(taskId, runs.add(run));
    try {
      await this.#handle(job, jobContext, taskId, cancel);
    } finally {
      runs.delete(run);
      if (runs.size === 0) this.#running.delete(taskId);
      ended.resolve();
    }
  };

  async #handle(
    job: Job,
    jobContext: JobContext,
    taskId: string,
    cancel: AbortController,
  ): Promise<void> {
    const { tasks, clock } = this.deps;
    let task = await tasks.get(job.tenantId, taskId);
    if (!task || isFinal(task) || task.pausedAt !== null) return;
    // The task before its job, as a kill or a wake holds them.
    const complete = <T>(fn: (tx: Tx) => Promise<T>) =>
      jobContext.complete(fn, (tx) => tasks.lock(tx, job.tenantId, taskId));

    if (task.expiresAt !== null && clock.now() >= task.expiresAt) {
      await complete((tx) => this.#finish(tx, job.tenantId, taskId, 'expired'));
      return;
    }

    const stage = task.state === 'waiting' ? stageAfterWake(task.stage) : task.stage;
    // A call held for the user before a crash is held no longer: the new run asks again if need be.
    if (task.state !== 'running' || stage !== task.stage || task.waitingFor !== null) {
      // Re-read under the lock: a kill or pause may have landed since the read above.
      task = await transaction(this.deps.db, async (tx) => {
        const current = await tasks.lock(tx, job.tenantId, taskId);
        if (!current || isFinal(current) || current.pausedAt !== null) return undefined;
        const updated = await tasks.update(tx, current, {
          state: 'running',
          stage,
          waitingFor: null,
        });
        this.#publish(tx, updated);
        return updated;
      });
      if (!task) return;
    }

    const handlers = this.deps.handlers(task.kind);
    if (!handlers) {
      await complete((tx) =>
        this.#apply(
          tx,
          job.tenantId,
          taskId,
          stage,
          { kind: 'fail', reason: 'no handlers for this task kind' },
          EMPTY_USAGE,
        ),
      );
      return;
    }

    const journal = await readJournal(this.deps.db, task.tenantId, task.id);
    const pass = await this.#enterStage(task, stage, journal);
    let usage: Usage = EMPTY_USAGE;
    const tracker = {
      add: (partial: Partial<Usage>) => (usage = addUsage(usage, { ...EMPTY_USAGE, ...partial })),
    };
    const signal = AbortSignal.any([jobContext.signal, cancel.signal]);
    const context = createStageContext(this.deps, task, stage, pass, journal, signal, tracker);
    // Killed while the stage was being set up: the kill already finished the task.
    if (cancel.signal.aborted) return;

    const started = clock.now();
    let outcome: StageOutcome;
    try {
      outcome = await handlers[stage](context);
    } catch (error) {
      // Killed mid-stage: the kill already finished the task and removed this job.
      if (cancel.signal.aborted) return;
      if (error instanceof ApprovalWait) {
        outcome = {
          kind: 'wait',
          reason: { kind: 'approval', approvalId: error.approvalId },
          note: 'Waiting for your approval',
        };
      } else if (error instanceof EscalationError) {
        outcome = {
          kind: 'wait',
          reason: { kind: 'user', question: error.message, ...(error.failure && { error: true }) },
          note: 'escalated',
        };
      } else {
        throw error;
      }
    }
    if (cancel.signal.aborted) return;
    tracker.add({ timeMs: clock.now() - started });
    await complete((tx) => this.#apply(tx, job.tenantId, taskId, stage, outcome, usage));
  }

  /** A job that failed for good: the task stops and asks its owner rather than failing silently. */
  readonly onDead = async (job: Job, error: unknown): Promise<void> => {
    if (!job.taskId) return;
    const taskId = job.taskId;
    await transaction(this.deps.db, async (tx) => {
      const task = await this.deps.tasks.lock(tx, job.tenantId, taskId);
      if (!task || isFinal(task)) return;
      const name = error instanceof Error ? error.name : 'error';
      await this.#journal(tx, task, task.stage, 'task.error', { error: name });
      const ended = this.deps.handlers(task.kind)?.ended;
      if (ended) {
        const failed = await this.deps.tasks.update(tx, task, {
          state: 'failed',
          waitingFor: null,
          result: { error: `Stopped after an error (${name}).` },
        });
        const settled = (await ended(tx, failed)) ?? failed;
        await this.#wakeParent(tx, settled);
        await this.deps.stopped?.(tx, settled);
        this.#publish(tx, settled);
        return;
      }
      const updated = await this.deps.tasks.update(tx, task, {
        state: 'waiting',
        waitingFor: {
          kind: 'user',
          question: `Stopped after an error (${name}). Retry or stop?`,
          error: true,
        },
      });
      await this.deps.stopped?.(tx, updated);
      this.#publish(tx, updated);
    });
  };

  async pause(tenantId: string, taskId: string): Promise<void> {
    await transaction(this.deps.db, async (tx) => {
      const task = await this.deps.tasks.lock(tx, tenantId, taskId);
      if (!task || isFinal(task) || task.pausedAt !== null) return;
      await this.#deletePendingRun(tx, taskId);
      await this.#journal(tx, task, task.stage, 'task.paused', {});
      this.#publish(
        tx,
        await this.deps.tasks.update(tx, task, { pausedAt: this.deps.clock.now() }),
      );
    });
  }

  /** Resume a paused task, or retry one that stopped to ask its owner. */
  async resume(tenantId: string, taskId: string): Promise<void> {
    await transaction(this.deps.db, async (tx) => {
      const task = await this.deps.tasks.lock(tx, tenantId, taskId);
      if (!task || isFinal(task)) return;
      await this.#journal(tx, task, task.stage, 'task.resumed', {});
      // The question it stopped to ask has its answer: it no longer waits on its owner.
      const waitingFor = task.waitingFor?.kind === 'user' ? null : task.waitingFor;
      const updated = await this.deps.tasks.update(tx, task, { pausedAt: null, waitingFor });
      await this.deps.tasks.enqueueRun(tx, updated, this.deps.clock.now());
      this.#publish(tx, updated);
    });
  }

  /** Discard a task and everything under it. Returns the tasks discarded. */
  async kill(tenantId: string, taskId: string): Promise<string[]> {
    const killed = await transaction(this.deps.db, (tx) =>
      this.#finish(tx, tenantId, taskId, 'discarded'),
    );
    for (const id of killed) for (const run of this.#running.get(id) ?? []) run.cancel.abort();
    return killed;
  }

  /**
   * Resolves once the stages of these tasks running in this process have ended. A killed stage
   * learns of it at once, but can take a moment to wind down, as a sandboxed command it waits on
   * to exit.
   */
  async ended(taskIds: string[]): Promise<void> {
    await Promise.all(
      taskIds.flatMap((id) => [...(this.#running.get(id) ?? [])].map((run) => run.ended)),
    );
  }

  /** Show a running task as waiting for the user while a CLI agent holds a call for approval. */
  async showHeld(
    tenantId: string,
    taskId: string,
    heldApproval: () => string | undefined,
  ): Promise<void> {
    await transaction(this.deps.db, async (tx) => {
      const task = await this.deps.tasks.lock(tx, tenantId, taskId);
      if (task?.state !== 'running') return;
      // Read under the lock: calls held and ended side by side settle on the latest answer.
      const approvalId = heldApproval();
      const held = task.waitingFor?.kind === 'approval' ? task.waitingFor.approvalId : undefined;
      if (approvalId === held) return;
      const waitingFor = approvalId ? { kind: 'approval' as const, approvalId } : null;
      this.#publish(tx, await this.deps.tasks.update(tx, task, { waitingFor }));
    });
  }

  /** Stage passes number each entry into a stage. A wait does not end a pass, so waking replays it. */
  async #enterStage(
    task: StoredTask,
    stage: Stage,
    journal: readonly JournalEntry[],
  ): Promise<number> {
    let open: { stage: Stage; pass: number } | undefined;
    let entries = 0;
    for (const entry of journal) {
      if (entry.kind === 'stage.enter') {
        const { pass } = StageEnter.parse(entry.data);
        open = { stage: entry.stage, pass };
        if (entry.stage === stage) entries++;
      } else if (entry.kind === 'stage.exit') {
        open = undefined;
      }
    }
    if (open?.stage === stage) return open.pass;
    const pass = entries + 1;
    await transaction(this.deps.db, (tx) =>
      this.#journal(tx, task, stage, 'stage.enter', { pass }),
    );
    return pass;
  }

  async #apply(
    tx: Tx,
    tenantId: string,
    taskId: string,
    stage: Stage,
    outcome: StageOutcome,
    usage: Usage,
  ): Promise<void> {
    const { tasks, clock } = this.deps;
    const task = await tasks.lock(tx, tenantId, taskId);
    // Killed or paused while the stage ran: its steps are committed and will replay on resume.
    if (!task || isFinal(task) || task.pausedAt !== null) return;
    const totalUsage = addUsage(task.usage, usage);
    const next = transition(stage, task.bounces, outcome);
    const t = next.transition;
    const note = 'note' in outcome ? outcome.note : outcome.reason;
    const parked = t.kind === 'wait' || t.kind === 'escalate';
    await this.#journal(tx, task, stage, parked ? 'stage.wait' : 'stage.exit', {
      outcome: outcome.kind,
      note,
    });

    let updated: StoredTask;
    if (t.kind === 'continue') {
      updated = await tasks.update(tx, task, {
        stage: t.stage,
        waitingFor: null,
        usage: totalUsage,
        bounces: next.bounces,
      });
      await tasks.enqueueRun(tx, updated, clock.now());
    } else if (t.kind === 'wait' || t.kind === 'escalate') {
      const reason: WaitReason =
        t.kind === 'wait' ? t.reason : { kind: 'user', question: t.question };
      const check = this.#waitChecks[reason.kind];
      if (check && (await check(tx, task, reason))) {
        // The signal arrived while the stage ran: carry on instead of waiting for a lost wake.
        updated = await tasks.update(tx, task, {
          waitingFor: null,
          usage: totalUsage,
          bounces: next.bounces,
        });
        await tasks.enqueueRun(tx, updated, clock.now());
      } else {
        updated = await tasks.update(tx, task, {
          state: 'waiting',
          waitingFor: reason,
          usage: totalUsage,
          bounces: next.bounces,
        });
        if (reason.kind === 'until') await tasks.enqueueRun(tx, updated, reason.at);
        // A parent can come to wait for a child after that child stopped to ask.
        if (reason.kind === 'user' || reason.kind === 'child') {
          await this.deps.stopped?.(tx, updated);
        }
      }
    } else {
      updated = await tasks.update(tx, task, {
        state: t.kind === 'done' ? 'done' : 'failed',
        waitingFor: null,
        result: t.kind === 'done' ? t.result : { error: t.reason },
        usage: totalUsage,
        bounces: next.bounces,
      });
      updated = (await this.deps.handlers(updated.kind)?.ended?.(tx, updated)) ?? updated;
      await this.#wakeParent(tx, updated);
      await this.deps.stopped?.(tx, updated);
    }
    this.#publish(tx, updated);
  }

  /**
   * End a task and its live children. Their jobs go too, even leased ones: a stage still
   * running elsewhere then loses its lease and can't commit. Returns the IDs it ended.
   */
  async #finish(
    tx: Tx,
    tenantId: string,
    taskId: string,
    state: 'expired' | 'discarded',
  ): Promise<string[]> {
    const task = await this.deps.tasks.lock(tx, tenantId, taskId);
    if (!task || isFinal(task)) return [];
    await tx.db.deleteFrom('jobs').where('dedupe_key', '=', `task:${taskId}`).execute();
    await this.#journal(tx, task, task.stage, `task.${state}`, {});
    const finished = await this.deps.tasks.update(tx, task, { state, waitingFor: null });
    const updated = (await this.deps.handlers(finished.kind)?.ended?.(tx, finished)) ?? finished;
    const ended = [taskId];
    for (const child of await this.deps.tasks.children(tenantId, taskId, tx)) {
      if (!isFinal(child)) ended.push(...(await this.#finish(tx, tenantId, child.id, 'discarded')));
    }
    await this.#wakeParent(tx, updated);
    await this.deps.stopped?.(tx, updated);
    this.#publish(tx, updated);
    return ended;
  }

  async #wakeParent(tx: Tx, task: StoredTask): Promise<void> {
    if (!task.parentId) return;
    const parent = await this.deps.tasks.lock(tx, task.tenantId, task.parentId);
    if (parent) await this.deps.tasks.wake(tx, parent);
  }

  async #deletePendingRun(tx: Tx, taskId: string): Promise<void> {
    await tx.db
      .deleteFrom('jobs')
      .where('dedupe_key', '=', `task:${taskId}`)
      .where('lease_owner', 'is', null)
      .execute();
  }

  async #journal(tx: Tx, task: StoredTask, stage: Stage, kind: string, data: unknown) {
    await appendEntry(tx, task.tenantId, task.id, { kind, stage, data }, this.deps.clock.now());
  }

  #publish(tx: Tx, task: StoredTask): void {
    tx.afterCommit(() =>
      this.deps.events.emit({
        tenantId: task.tenantId,
        event: { type: 'task', task: toTaskDto(task) },
      }),
    );
  }
}
