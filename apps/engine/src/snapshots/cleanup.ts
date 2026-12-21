import type { Db } from '../db/database.js';
import { type Tx, transaction } from '../db/transaction.js';
import type { Queue } from '../queue/queue.js';
import type { JobContext } from '../queue/worker.js';
import type { Snapshots } from './snapshots.js';

/** The daily snapshot cleanup; the hourly auto-archive sweep is a maintenance job too. */
export const CLEANUP_JOB = 'maintenance';

/** The next local midnight after `now`, in the process's zone (the Mac's). */
export function nextMidnight(now: number): number {
  const date = new Date(now);
  date.setHours(24, 0, 0, 0);
  return date.getTime();
}

/**
 * Queue the cleanup for the coming midnight. Queued jobs outlive the engine, so one missed while
 * the Mac slept or tippi was closed runs at the next start.
 */
export async function scheduleCleanup(
  db: Db,
  queue: Queue,
  tenantId: string,
  now: number,
): Promise<void> {
  await transaction(db, (tx) => enqueueCleanup(queue, tx, tenantId, now));
}

function enqueueCleanup(
  queue: Queue,
  tx: Tx,
  tenantId: string,
  now: number,
): Promise<string | null> {
  const runAt = nextMidnight(now);
  return queue.enqueue(tx, {
    tenantId,
    lane: 'system',
    kind: CLEANUP_JOB,
    runAt,
    dedupeKey: `snapshot-cleanup:${runAt}`,
  });
}

/** Drop snapshots past their 14 days (WS-11), then queue the next night's run. */
export async function runCleanup(
  snapshots: Snapshots,
  queue: Queue,
  tenantId: string,
  now: () => number,
  context: JobContext,
): Promise<void> {
  await snapshots.pruneAll();
  await context.complete((tx) => enqueueCleanup(queue, tx, tenantId, now()));
}
