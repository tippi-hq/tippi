import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';
import { type Tx, transaction } from '../db/transaction.js';
import { newId } from '../ids.js';
import {
  backoffMs,
  DEFAULT_LANES,
  type Job,
  jobFromRow,
  type Lane,
  type LaneConfig,
  type NewJob,
  RetryableError,
} from './job.js';
import type { Wake } from './wake.js';

export interface QueueOptions {
  lanes?: Record<Lane, LaneConfig>;
  /** Most concurrent leases one tenant may hold, so a noisy tenant can't starve the rest. */
  tenantLeaseCap?: number;
  random?: () => number;
}

export type FailOutcome = { kind: 'retry'; runAt: number } | { kind: 'dead' };

/**
 * The database is the queue. Delivery is at-least-once; exactly-once effects come from
 * the task journal and side-effect records.
 */
export class Queue {
  readonly lanes: Record<Lane, LaneConfig>;
  readonly #tenantLeaseCap: number;
  readonly #random: () => number;

  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    readonly wake: Wake,
    options: QueueOptions = {},
  ) {
    this.lanes = options.lanes ?? DEFAULT_LANES;
    this.#tenantLeaseCap = options.tenantLeaseCap ?? 50;
    this.#random = options.random ?? Math.random;
  }

  /**
   * Insert in the caller's transaction. When an active job has the same dedupe key the new one
   * collapses into it and null is returned; with `advance`, an unleased duplicate is moved
   * earlier to the new run time instead, so an early wake is never lost.
   */
  async enqueue(tx: Tx, job: NewJob, options: { advance?: boolean } = {}): Promise<string | null> {
    const id = newId();
    const now = this.clock.now();
    const inserted = await tx.db
      .insertInto('jobs')
      .values({
        id,
        tenant_id: job.tenantId,
        agent_id: job.agentId ?? null,
        task_id: job.taskId ?? null,
        lane: job.lane,
        kind: job.kind,
        priority: job.priority ?? 0,
        run_at: job.runAt ?? now,
        attempts: 0,
        max_attempts: job.maxAttempts ?? this.lanes[job.lane].maxAttempts,
        lease_owner: null,
        lease_until: null,
        dedupe_key: job.dedupeKey ?? null,
        payload: JSON.stringify(job.payload ?? {}),
        created_at: now,
      })
      .onConflict((conflict) =>
        options.advance
          ? conflict
              .column('dedupe_key')
              .doUpdateSet({ run_at: (eb) => eb.ref('excluded.run_at') })
              .where('jobs.lease_owner', 'is', null)
              .whereRef('jobs.run_at', '>', 'excluded.run_at')
          : conflict.column('dedupe_key').doNothing(),
      )
      .returning('id')
      .executeTakeFirst();
    await this.wake.notify(tx, job.lane);
    return inserted?.id === id ? id : null;
  }

  /** Lease up to `limit` eligible jobs in a lane, highest priority then oldest first. */
  async claim(lane: Lane, limit: number, owner: string): Promise<Job[]> {
    if (limit <= 0) return [];
    const now = this.clock.now();
    const leaseUntil = now + this.lanes[lane].leaseMs;
    const rows = await transaction(this.db, async (tx) => {
      const busyTenants = tx.db
        .selectFrom('jobs')
        .select('tenant_id')
        .where('lease_until', '>=', now)
        .groupBy('tenant_id')
        .having((eb) => eb.fn.countAll(), '>=', this.#tenantLeaseCap);
      let eligible = tx.db
        .selectFrom('jobs')
        .select('id')
        .where('lane', '=', lane)
        .where('run_at', '<=', now)
        .where((eb) => eb.or([eb('lease_until', 'is', null), eb('lease_until', '<', now)]))
        .where('tenant_id', 'not in', busyTenants)
        .orderBy('priority', 'desc')
        .orderBy('run_at', 'asc')
        .limit(limit);
      if (this.db.kind === 'postgres') eligible = eligible.forUpdate().skipLocked();
      return tx.db
        .updateTable('jobs')
        .set((eb) => ({
          lease_owner: owner,
          lease_until: leaseUntil,
          attempts: eb('attempts', '+', 1),
        }))
        .where('id', 'in', eligible)
        .returningAll()
        .execute();
    });
    return rows.map(jobFromRow).sort((a, b) => b.priority - a.priority || a.runAt - b.runAt);
  }

  /** Extend a lease. Returns false when the lease was lost, so the worker must stop. */
  async heartbeat(job: Job, owner: string): Promise<boolean> {
    const result = await this.db.kysely
      .updateTable('jobs')
      .set({ lease_until: this.clock.now() + this.lanes[job.lane].leaseMs })
      .where('id', '=', job.id)
      .where('lease_owner', '=', owner)
      .executeTakeFirst();
    return result.numUpdatedRows > 0n;
  }

  /** Delete a finished job inside the caller's transaction, next to its journal write. */
  async complete(tx: Tx, job: Job, owner: string): Promise<boolean> {
    const result = await tx.db
      .deleteFrom('jobs')
      .where('id', '=', job.id)
      .where('lease_owner', '=', owner)
      .executeTakeFirst();
    return result.numDeletedRows > 0n;
  }

  /** Retry with backoff if the error is transient and attempts remain; otherwise move to dead_jobs. */
  async fail(job: Job, owner: string, error: unknown): Promise<FailOutcome> {
    const now = this.clock.now();
    if (error instanceof RetryableError && job.attempts < job.maxAttempts) {
      const runAt = now + backoffMs(job.attempts, this.#random(), error.retryAfterMs);
      await transaction(this.db, async (tx) => {
        await tx.db
          .updateTable('jobs')
          .set({ run_at: runAt, lease_owner: null, lease_until: null })
          .where('id', '=', job.id)
          .where('lease_owner', '=', owner)
          .execute();
        await this.wake.notify(tx, job.lane);
      });
      return { kind: 'retry', runAt };
    }
    await transaction(this.db, async (tx) => {
      const row = await tx.db
        .deleteFrom('jobs')
        .where('id', '=', job.id)
        .where('lease_owner', '=', owner)
        .returningAll()
        .executeTakeFirst();
      if (!row) return;
      await tx.db
        .insertInto('dead_jobs')
        .values({ ...row, error: describeError(error), died_at: now })
        .execute();
    });
    return { kind: 'dead' };
  }

  /** Hand back this owner's leases on a clean shutdown, so the work is picked up at once. */
  async releaseLeases(owner: string): Promise<void> {
    await this.db.kysely
      .updateTable('jobs')
      .set({ lease_owner: null, lease_until: null })
      .where('lease_owner', '=', owner)
      .execute();
  }

  /**
   * Local mode only: one engine process owns the database, so after a restart every
   * lease belongs to a dead process and can be released immediately.
   */
  async releaseAllLeases(): Promise<void> {
    await this.db.kysely
      .updateTable('jobs')
      .set({ lease_owner: null, lease_until: null })
      .where('lease_owner', 'is not', null)
      .execute();
  }

  /** Earliest time a currently-unleased job in the lane becomes eligible, for sleeping. */
  async nextRunAt(lane: Lane): Promise<number | null> {
    const row = await this.db.kysely
      .selectFrom('jobs')
      .select((eb) => eb.fn.min('run_at').as('next'))
      .where('lane', '=', lane)
      .where('lease_until', 'is', null)
      .executeTakeFirst();
    return row?.next == null ? null : Number(row.next);
  }
}

/** Error class and message only: messages from our own code carry IDs, not user content. */
function describeError(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`.slice(0, 1000);
  return 'Unknown error';
}
