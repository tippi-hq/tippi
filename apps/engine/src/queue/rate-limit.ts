import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';
import { transaction } from '../db/transaction.js';

export interface BucketSpec {
  capacity: number;
  refillPerSecond: number;
}

export type TakeResult = { ok: true } | { ok: false; waitMs: number };

/** Shared token buckets (per tenant, model provider or connector), stored in the database. */
export class RateLimiter {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
  ) {}

  async take(key: string, spec: BucketSpec, cost = 1): Promise<TakeResult> {
    const now = this.clock.now();
    return transaction(this.db, async (tx) => {
      await tx.db
        .insertInto('rate_buckets')
        .values({
          key,
          tokens: spec.capacity,
          capacity: spec.capacity,
          refill_per_second: spec.refillPerSecond,
          updated_at: now,
        })
        .onConflict((conflict) => conflict.column('key').doNothing())
        .execute();
      let select = tx.db.selectFrom('rate_buckets').selectAll().where('key', '=', key);
      if (this.db.kind === 'postgres') select = select.forUpdate();
      const bucket = await select.executeTakeFirstOrThrow();
      const elapsedSeconds = Math.max(0, now - Number(bucket.updated_at)) / 1000;
      const available = Math.min(
        spec.capacity,
        bucket.tokens + elapsedSeconds * spec.refillPerSecond,
      );
      const ok = available >= cost;
      await tx.db
        .updateTable('rate_buckets')
        .set({
          tokens: ok ? available - cost : available,
          capacity: spec.capacity,
          refill_per_second: spec.refillPerSecond,
          updated_at: now,
        })
        .where('key', '=', key)
        .execute();
      if (ok) return { ok: true };
      return { ok: false, waitMs: Math.ceil(((cost - available) / spec.refillPerSecond) * 1000) };
    });
  }
}
