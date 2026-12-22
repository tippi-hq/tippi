import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';
import { type Tx, transaction } from '../db/transaction.js';
import { newId } from '../ids.js';
import { log } from '../log.js';
import type { Job, Lane } from './job.js';
import type { FailOutcome, Queue } from './queue.js';

export interface JobContext {
  /** Aborted when the lease is lost or the worker stops. */
  readonly signal: AbortSignal;
  /**
   * Finish the job inside `fn`'s transaction, so the outcome and the delete commit together.
   * `lockFirst` takes the rows the outcome writes before the job's own, in the order every other
   * writer takes them, so a writer holding those rows and removing the job can't deadlock with it.
   */
  complete<T>(fn: (tx: Tx) => Promise<T>, lockFirst?: (tx: Tx) => Promise<unknown>): Promise<T>;
}

export type JobHandler = (job: Job, context: JobContext) => Promise<void>;

export interface WorkerHooks {
  /** Called when a job runs out of retries or fails permanently, so its task can escalate. */
  onDead?(job: Job, error: unknown): Promise<void>;
}

export class LeaseLostError extends Error {
  constructor(jobId: string) {
    super(`Lease lost for job ${jobId}`);
    this.name = 'LeaseLostError';
  }
}

/** Maximum idle sleep: the polling fallback behind wake signals. */
const MAX_IDLE_MS = 1000;

/** Runs one lane: claims jobs up to the lane's concurrency and keeps their leases alive. */
export class LaneWorker {
  readonly owner = `worker-${newId()}`;
  readonly #running = new Set<Promise<void>>();
  readonly #stop = new AbortController();
  #loop: Promise<void> | undefined;

  constructor(
    private readonly lane: Lane,
    private readonly db: Db,
    private readonly queue: Queue,
    private readonly clock: Clock,
    private readonly handler: JobHandler,
    private readonly hooks: WorkerHooks = {},
  ) {}

  start(): void {
    this.#loop ??= this.#run();
  }

  /** Stop claiming, abort running jobs, wait for them to settle and hand back their leases. */
  async stop(): Promise<void> {
    this.#stop.abort();
    await this.#loop;
    await Promise.allSettled(this.#running);
    await this.queue.releaseLeases(this.owner);
  }

  async #run(): Promise<void> {
    const { concurrency } = this.queue.lanes[this.lane];
    while (!this.#stop.signal.aborted) {
      const free = concurrency - this.#running.size;
      const jobs = await this.queue.claim(this.lane, free, this.owner).catch((error: unknown) => {
        log.error('queue.claim_failed', error, { lane: this.lane });
        return [];
      });
      // Stopped during the claim: a job started now would never hear of it. `stop` hands it back.
      if (this.#stop.signal.aborted) return;
      for (const job of jobs) {
        const running = this.#execute(job)
          .catch((error: unknown) => log.error('job.unhandled', error, { jobId: job.id }))
          .finally(() => this.#running.delete(running));
        this.#running.add(running);
      }
      if (this.#running.size >= concurrency) {
        await Promise.race(this.#running);
        continue;
      }
      if (jobs.length > 0) continue;
      const idleMs = await this.#idleMs().catch(() => MAX_IDLE_MS);
      await this.queue.wake.wait(this.lane, idleMs, this.#stop.signal);
    }
  }

  async #idleMs(): Promise<number> {
    const next = await this.queue.nextRunAt(this.lane);
    if (next === null) return MAX_IDLE_MS;
    return Math.min(MAX_IDLE_MS, Math.max(0, next - this.clock.now()));
  }

  async #execute(job: Job): Promise<void> {
    const lease = new AbortController();
    const stopListener = () => lease.abort();
    this.#stop.signal.addEventListener('abort', stopListener, { once: true });
    const interval = this.queue.lanes[this.lane].leaseMs / 3;
    const heartbeat = setInterval(() => {
      this.queue.heartbeat(job, this.owner).then(
        (held) => {
          if (!held) lease.abort();
        },
        () => lease.abort(),
      );
    }, interval);
    let completed = false;
    const context: JobContext = {
      signal: lease.signal,
      // Delete first: the outcome may enqueue the task's next job under the same dedupe key,
      // and a job whose lease was lost must not commit an outcome at all.
      complete: (fn, lockFirst) =>
        transaction(this.db, async (tx) => {
          await lockFirst?.(tx);
          if (!(await this.queue.complete(tx, job, this.owner))) {
            lease.abort();
            throw new LeaseLostError(job.id);
          }
          const result = await fn(tx);
          completed = true;
          return result;
        }),
    };
    try {
      await this.handler(job, context);
      if (!completed) await transaction(this.db, (tx) => this.queue.complete(tx, job, this.owner));
    } catch (error) {
      // A lost lease means another worker owns the job now: leave it alone.
      if (lease.signal.aborted) return;
      const outcome: FailOutcome = await this.queue.fail(job, this.owner, error);
      if (outcome.kind === 'dead') await this.hooks.onDead?.(job, error);
    } finally {
      clearInterval(heartbeat);
      this.#stop.signal.removeEventListener('abort', stopListener);
    }
  }
}
