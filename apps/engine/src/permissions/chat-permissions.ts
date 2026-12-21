import type { PermissionScope } from '@tippi/protocol';
import { type Kysely, sql } from 'kysely';
import { z } from 'zod';
import type { Db } from '../db/database.js';
import type { Database } from '../db/schema.js';
import type { Tx } from '../db/transaction.js';
import { newId } from '../ids.js';

const Answer = z.enum(['allow', 'deny']);
export type Answer = z.infer<typeof Answer>;

/** An answer the user gave in a chat, holding for the rest of it. */
export interface ChatPermission {
  key: string;
  label: string;
  answer: Answer;
  answeredAt: number;
}

/**
 * Hold the chat's answers and its project's allows still until `tx` ends, so a question is never
 * asked just as an answer that covers it lands, in the chat or anywhere in the project. The chat
 * row first, then a lock of the project's allows alone: work starting in the project shares the
 * project row, so locking that row would stall it. SQLite runs one write at a time already.
 */
export async function lockChat(db: Db, tx: Tx, tenantId: string, sessionId: string): Promise<void> {
  if (db.kind !== 'postgres') return;
  const chat = await tx.db
    .selectFrom('sessions')
    .select('project_id')
    .where('tenant_id', '=', tenantId)
    .where('id', '=', sessionId)
    .forUpdate()
    .executeTakeFirst();
  if (!chat) return;
  const allows = `project_permissions:${tenantId}:${chat.project_id}`;
  await sql`select pg_advisory_xact_lock(hashtextextended(${allows}, 0))`.execute(tx.db);
}

/** Record an answer for each scope it covers; a later answer replaces an earlier one. */
export async function recordAnswer(
  tx: Tx,
  input: {
    tenantId: string;
    sessionId: string;
    covers: readonly PermissionScope[];
    answer: Answer;
    now: number;
  },
): Promise<void> {
  // One order for every answer, so two at once never wait on each other's row locks.
  const covers = [...input.covers].sort((a, b) => a.key.localeCompare(b.key));
  for (const scope of covers) {
    await tx.db
      .insertInto('chat_permissions')
      .values({
        id: newId(),
        tenant_id: input.tenantId,
        session_id: input.sessionId,
        scope_key: scope.key,
        label: scope.label,
        decision: input.answer,
        created_at: input.now,
      })
      .onConflict((conflict) =>
        conflict
          .columns(['tenant_id', 'session_id', 'scope_key'])
          .doUpdateSet({ label: scope.label, decision: input.answer, created_at: input.now }),
      )
      .execute();
  }
}

/** Everything the user answered in a chat: a handful of rows. */
export async function listAnswers(
  db: Kysely<Database>,
  tenantId: string,
  sessionId: string,
): Promise<ChatPermission[]> {
  const rows = await db
    .selectFrom('chat_permissions')
    .selectAll()
    .where('tenant_id', '=', tenantId)
    .where('session_id', '=', sessionId)
    .orderBy('created_at')
    .execute();
  return rows.map((row) => ({
    key: row.scope_key,
    label: row.label,
    answer: Answer.parse(row.decision),
    answeredAt: Number(row.created_at),
  }));
}

/**
 * Take back one answer, so the agent asks again next time. Only the answer named goes: taking back
 * an Allow never lifts a refusal by the same key. False when there was nothing to take.
 */
export async function forgetAnswer(
  db: Kysely<Database>,
  input: { tenantId: string; sessionId: string; key: string; answer: Answer },
): Promise<boolean> {
  const result = await db
    .deleteFrom('chat_permissions')
    .where('tenant_id', '=', input.tenantId)
    .where('session_id', '=', input.sessionId)
    .where('scope_key', '=', input.key)
    .where('decision', '=', input.answer)
    .executeTakeFirst();
  return Number(result.numDeletedRows) > 0;
}
