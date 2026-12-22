import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Db } from '../src/db/database.js';
import { transaction } from '../src/db/transaction.js';
import { type NewJob, RetryableError } from '../src/queue/job.js';
import { Queue } from '../src/queue/queue.js';
import { RateLimiter } from '../src/queue/rate-limit.js';
import { createWake, type Wake } from '../src/queue/wake.js';
import { LaneWorker } from '../src/queue/worker.js';
import { DATABASE_KINDS, freshDatabase } from './databases.js';

const T0 = Date.UTC(2026, 0, 5, 8, 0, 0); // a Monday, 08:00 UTC

describe.each(DATABASE_KINDS)('queue contract (%s)', (kind) => {
  let db: Db;
  let wake: Wake;
  let queue: Queue;
  const clock = {
    time: T0,
    now() {
      return this.time;
    },
  };

  beforeEach(async () => {
    clock.time = T0;
    db = await freshDatabase(kind);
    wake = await createWake(db);
    queue = new Queue(db, clock, wake, { random: () => 0.5, tenantLeaseCap: 2 });
  });

  afterEach(async () => {
    await wake.close();
    await db.close();
  });

  const enqueue = (job: Partial<NewJob> = {}) =>
    transaction(db, (tx) =>
      queue.enqueue(tx, { tenantId: 't1', lane: 'llm', kind: 'step', ...job }),
    );

  it('claims a job once, setting a lease and counting the attempt', async () => {
    const id = await enqueue({ payload: { taskId: 'x' } });
    const [job] = await queue.claim('llm', 10, 'a');
    expect(job?.id).toBe(id);
    expect(job?.attempts).toBe(1);
    expect(job?.leaseUntil).toBe(T0 + queue.lanes.llm.leaseMs);
    expect(job?.payload).toEqual({ taskId: 'x' });
    expect(await queue.claim('llm', 10, 'b')).toEqual([]);
  });

  it('collapses duplicate active jobs by dedupe key, and frees the key on completion', async () => {
    expect(await enqueue({ dedupeKey: 'wake:1' })).not.toBeNull();
    expect(await enqueue({ dedupeKey: 'wake:1' })).toBeNull();
    const [job] = await queue.claim('llm', 10, 'a');
    if (!job) throw new Error('expected a job');
    await transaction(db, (tx) => queue.complete(tx, job, 'a'));
    expect(await enqueue({ dedupeKey: 'wake:1' })).not.toBeNull();
  });

  it('orders by priority, then by run_at', async () => {
    const low = await enqueue({ priority: 0, runAt: T0 - 2000 });
    const high = await enqueue({ priority: 5, runAt: T0 });
    const lowNewer = await enqueue({ priority: 0, runAt: T0 - 1000 });
    const jobs = await queue.claim('llm', 10, 'a');
    expect(jobs.map((job) => job.id)).toEqual([high, low, lowNewer]);
  });

  it('keeps lanes apart and holds future jobs until due', async () => {
    await enqueue({ lane: 'sandbox' });
    const future = await enqueue({ runAt: T0 + 5000 });
    expect(await queue.claim('llm', 10, 'a')).toEqual([]);
    expect(await queue.nextRunAt('llm')).toBe(T0 + 5000);
    clock.time = T0 + 5000;
    expect((await queue.claim('llm', 10, 'a')).map((job) => job.id)).toEqual([future]);
  });

  it('makes a job claimable again when its lease expires (stalled worker)', async () => {
    await enqueue();
    const [first] = await queue.claim('llm', 10, 'crashed');
    if (!first) throw new Error('expected a job');
    clock.time = T0 + queue.lanes.llm.leaseMs + 1;
    const [again] = await queue.claim('llm', 10, 'b');
    expect(again?.id).toBe(first.id);
    expect(again?.attempts).toBe(2);
    expect(await queue.heartbeat(first, 'crashed')).toBe(false);
    await expect(transaction(db, (tx) => queue.complete(tx, first, 'crashed'))).resolves.toBe(
      false,
    );
  });

  it('extends a lease on heartbeat', async () => {
    await enqueue();
    const [job] = await queue.claim('llm', 10, 'a');
    if (!job) throw new Error('expected a job');
    clock.time = T0 + 30_000;
    expect(await queue.heartbeat(job, 'a')).toBe(true);
    clock.time = T0 + queue.lanes.llm.leaseMs + 1;
    expect(await queue.claim('llm', 10, 'b')).toEqual([]);
  });

  it('retries transient failures with backoff and honours Retry-After', async () => {
    await enqueue();
    const [job] = await queue.claim('llm', 10, 'a');
    if (!job) throw new Error('expected a job');
    const outcome = await queue.fail(job, 'a', new RetryableError('429', 30_000));
    expect(outcome).toEqual({ kind: 'retry', runAt: T0 + 30_000 });
    expect(await queue.claim('llm', 10, 'a')).toEqual([]);
    clock.time = T0 + 30_000;
    expect(await queue.claim('llm', 10, 'a')).toHaveLength(1);
  });

  it('moves permanent failures and exhausted retries to dead_jobs', async () => {
    await enqueue({ maxAttempts: 1 });
    await enqueue({ priority: -1 });
    const [exhausted, permanent] = await queue.claim('llm', 10, 'a');
    if (!exhausted || !permanent) throw new Error('expected two jobs');
    expect(await queue.fail(exhausted, 'a', new RetryableError('503'))).toEqual({ kind: 'dead' });
    expect(await queue.fail(permanent, 'a', new Error('bad input'))).toEqual({ kind: 'dead' });
    const dead = await db.kysely.selectFrom('dead_jobs').selectAll().execute();
    expect(dead.map((row) => row.error).sort()).toEqual([
      'Error: bad input',
      'RetryableError: 503',
    ]);
    expect(await db.kysely.selectFrom('jobs').selectAll().execute()).toEqual([]);
  });

  it('caps concurrent leases per tenant so one tenant cannot starve another', async () => {
    for (let i = 0; i < 4; i++) await enqueue({ tenantId: 'noisy', runAt: T0 - 10 });
    await enqueue({ tenantId: 'quiet' });
    expect(await queue.claim('llm', 2, 'a')).toHaveLength(2);
    const next = await queue.claim('llm', 10, 'a');
    expect(next.map((job) => job.tenantId)).toEqual(['quiet']);
  });

  it('never hands the same job to two concurrent claimers', async () => {
    for (let i = 0; i < 20; i++) await enqueue({ tenantId: `t${i}` });
    const batches = await Promise.all(
      ['a', 'b', 'c', 'd'].map((owner) => queue.claim('llm', 20, owner)),
    );
    const ids = batches.flat().map((job) => job.id);
    expect(ids).toHaveLength(20);
    expect(new Set(ids).size).toBe(20);
  });

  it('runs jobs through a lane worker and completes them with their outcome', async () => {
    const realClock = { now: () => Date.now() };
    const liveQueue = new Queue(db, realClock, wake);
    const seen: string[] = [];
    const worker = new LaneWorker('llm', db, liveQueue, realClock, async (job, context) => {
      await context.complete(async () => {
        seen.push(String(job.payload.n));
      });
    });
    worker.start();
    for (const n of [1, 2, 3]) {
      await transaction(db, (tx) =>
        liveQueue.enqueue(tx, { tenantId: 't1', lane: 'llm', kind: 'step', payload: { n } }),
      );
    }
    await expect.poll(() => seen.length, { timeout: 3000 }).toBe(3);
    await worker.stop();
    expect(seen.sort()).toEqual(['1', '2', '3']);
    expect(await db.kysely.selectFrom('jobs').selectAll().execute()).toEqual([]);
  });

  it('starts no job claimed while the worker stops, and hands it back', async () => {
    await enqueue();
    const started: string[] = [];
    const worker = new LaneWorker('llm', db, queue, clock, async (job) => {
      started.push(job.id);
    });
    const claim = queue.claim.bind(queue);
    let stopping: Promise<void> | undefined;
    vi.spyOn(queue, 'claim').mockImplementationOnce(async (...args) => {
      const jobs = await claim(...args);
      stopping = worker.stop();
      return jobs;
    });
    worker.start();
    await vi.waitFor(() => expect(stopping).toBeDefined());
    await stopping;
    expect(started).toEqual([]);
    expect(await queue.claim('llm', 10, 'next')).toHaveLength(1);
  });

  /** Whether `wait` returned within `ms`. */
  const returnsWithin = async (ms: number, wait: Promise<void>) => {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<'late'>((resolve) => {
      timer = setTimeout(() => resolve('late'), ms);
    });
    const result = await Promise.race([wait.then(() => 'woken' as const), late]);
    clearTimeout(timer);
    return result === 'woken';
  };

  it('keeps a signal that came while no worker waited, so a job queued then is not left', async () => {
    // One commit signals both lanes, in order: once `system` hears its own, `llm`'s came too.
    await transaction(db, async (tx) => {
      await wake.notify(tx, 'llm');
      await wake.notify(tx, 'system');
    });
    const never = new AbortController().signal;
    await wake.wait('system', 60_000, never);
    expect(await returnsWithin(1000, wake.wait('llm', 60_000, never))).toBe(true);
    // Used up: the next wait sleeps until a new signal.
    expect(await returnsWithin(200, wake.wait('llm', 60_000, AbortSignal.timeout(300)))).toBe(
      false,
    );
  });

  it('stops waiting at once when the stop came before the wait', async () => {
    const stopped = new AbortController();
    stopped.abort();
    expect(await returnsWithin(1000, wake.wait('llm', 60_000, stopped.signal))).toBe(true);
  });

  it('shares token buckets and reports how long to wait', async () => {
    const limiter = new RateLimiter(db, clock);
    const spec = { capacity: 2, refillPerSecond: 1 };
    expect(await limiter.take('anthropic', spec)).toEqual({ ok: true });
    expect(await limiter.take('anthropic', spec)).toEqual({ ok: true });
    expect(await limiter.take('anthropic', spec)).toEqual({ ok: false, waitMs: 1000 });
    clock.time = T0 + 1000;
    expect(await limiter.take('anthropic', spec)).toEqual({ ok: true });
  });
});
