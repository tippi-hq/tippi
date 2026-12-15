import { type JournalEntry, Stage } from '@dotkin/protocol';
import { z } from 'zod';
import type { Db } from '../db/database.js';
import { parseJson } from '../db/json.js';
import type { Tx } from '../db/transaction.js';
import { newId } from '../ids.js';

/** The journal format is versioned so entries survive moves between hosts and releases. */
export const JOURNAL_VERSION = 1;

export interface NewEntry {
  kind: string;
  stage: Stage;
  data: unknown;
}

/**
 * Append to a task's append-only record. Steps, pauses and kills can write concurrently, so
 * the task row is locked first: appends to one task are serialised (SQLite has one writer).
 */
export async function appendEntry(
  tx: Tx,
  tenantId: string,
  taskId: string,
  entry: NewEntry,
  now: number,
): Promise<number> {
  // SQLite needs no row lock: its write transactions are already exclusive.
  if (tx.dialect === 'postgres') {
    await tx.db.selectFrom('tasks').select('id').where('id', '=', taskId).forUpdate().execute();
  }
  const last = await tx.db
    .selectFrom('task_events')
    .select((eb) => eb.fn.max('seq').as('seq'))
    .where('task_id', '=', taskId)
    .executeTakeFirst();
  const seq = last?.seq == null ? 0 : Number(last.seq) + 1;
  await tx.db
    .insertInto('task_events')
    .values({
      id: newId(),
      tenant_id: tenantId,
      task_id: taskId,
      seq,
      kind: entry.kind,
      stage: entry.stage,
      data: JSON.stringify({ v: JOURNAL_VERSION, value: entry.data }),
      created_at: now,
    })
    .execute();
  return seq;
}

const Envelope = z.object({ v: z.number(), value: z.unknown() });

export async function readJournal(
  db: Db | Tx,
  tenantId: string,
  taskId: string,
): Promise<JournalEntry[]> {
  const kysely = 'kysely' in db ? db.kysely : db.db;
  const rows = await kysely
    .selectFrom('task_events')
    .selectAll()
    .where('tenant_id', '=', tenantId)
    .where('task_id', '=', taskId)
    .orderBy('seq')
    .execute();
  return rows.map((row) => ({
    id: row.id,
    taskId: row.task_id,
    seq: Number(row.seq),
    kind: row.kind,
    stage: Stage.parse(row.stage),
    data: parseJson(Envelope, row.data, 'task_events.data').value,
    createdAt: Number(row.created_at),
  }));
}
