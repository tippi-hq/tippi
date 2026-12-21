import { EventEmitter } from 'node:events';
import { sql } from 'kysely';
import pg from 'pg';
import type { Db } from '../db/database.js';
import type { Tx } from '../db/transaction.js';
import type { Lane } from './job.js';

const CHANNEL = 'tippi_jobs';

/** Wakes idle workers when a lane gets new work. Polling is the fallback, never the only path. */
export interface Wake {
  /** Signal the lane once the transaction commits. */
  notify(tx: Tx, lane: Lane): Promise<void>;
  /**
   * Resolve on a signal for the lane, the timeout or the abort, whichever comes first; at once
   * for a signal that came while no one waited, or a stop already asked for.
   */
  wait(lane: Lane, timeoutMs: number, signal: AbortSignal): Promise<void>;
  close(): Promise<void>;
}

export async function createWake(db: Db): Promise<Wake> {
  const events = new EventEmitter();
  events.setMaxListeners(0);
  // A worker checks the queue, then waits. A signal between the two finds no one waiting, so it
  // is kept for the next wait; otherwise the new job would sit until the polling fallback.
  const missed = new Set<string>();
  const emit = (lane: string) => {
    if (!events.emit(lane)) missed.add(lane);
  };
  const wait = (lane: Lane, timeoutMs: number, signal: AbortSignal) =>
    new Promise<void>((resolve) => {
      if (missed.delete(lane) || signal.aborted) {
        resolve();
        return;
      }
      const done = () => {
        clearTimeout(timer);
        events.off(lane, done);
        signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, Math.max(0, timeoutMs));
      events.once(lane, done);
      signal.addEventListener('abort', done, { once: true });
    });

  if (db.kind === 'sqlite') {
    return {
      notify: async (tx, lane) => tx.afterCommit(() => emit(lane)),
      wait,
      close: async () => {},
    };
  }

  // LISTEN does not work through a transaction-mode pooler, so it gets its own connection.
  const listener = new pg.Client({ connectionString: db.url });
  await listener.connect();
  listener.on('notification', (message) => {
    if (message.channel === CHANNEL && message.payload) emit(message.payload);
  });
  await listener.query(`listen ${CHANNEL}`);
  return {
    // NOTIFY inside a transaction is delivered on commit, which is exactly what we want.
    notify: async (tx, lane) => {
      await sql`select pg_notify(${CHANNEL}, ${lane})`.execute(tx.db);
    },
    wait,
    close: () => listener.end(),
  };
}
