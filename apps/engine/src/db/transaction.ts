import type { Transaction } from 'kysely';
import type { Db } from './database.js';
import type { Database } from './schema.js';

/** A database transaction plus hooks that run only once it has committed. */
export interface Tx {
  readonly db: Transaction<Database>;
  readonly dialect: Db['kind'];
  afterCommit(callback: () => void): void;
}

export async function transaction<T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const callbacks: Array<() => void> = [];
  const result = await db.kysely.transaction().execute((trx) =>
    fn({
      db: trx,
      dialect: db.kind,
      afterCommit: (callback) => callbacks.push(callback),
    }),
  );
  for (const callback of callbacks) callback();
  return result;
}
