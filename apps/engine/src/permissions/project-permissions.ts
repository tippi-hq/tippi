import type { PermissionScope } from '@tippi/protocol';
import type { Kysely } from 'kysely';
import type { Database } from '../db/schema.js';
import type { Tx } from '../db/transaction.js';
import { newId } from '../ids.js';
import type { ChatPermission } from './chat-permissions.js';

/** Allows that hold in every chat of a project: Always in this project (TP-301, TP-305). */
export async function listProjectAllows(
  db: Kysely<Database>,
  tenantId: string,
  projectId: string,
): Promise<ChatPermission[]> {
  const rows = await db
    .selectFrom('project_permissions')
    .selectAll()
    .where('tenant_id', '=', tenantId)
    .where('project_id', '=', projectId)
    .orderBy('created_at')
    .execute();
  return rows.map((row) => ({
    key: row.scope_key,
    label: row.label,
    answer: 'allow',
    answeredAt: Number(row.created_at),
  }));
}

export async function recordProjectAllow(
  tx: Tx,
  input: { tenantId: string; projectId: string; covers: readonly PermissionScope[]; now: number },
): Promise<void> {
  // One order for every answer, so two at once never wait on each other's row locks.
  const covers = [...input.covers].sort((a, b) => a.key.localeCompare(b.key));
  for (const scope of covers) {
    await tx.db
      .insertInto('project_permissions')
      .values({
        id: newId(),
        tenant_id: input.tenantId,
        project_id: input.projectId,
        scope_key: scope.key,
        label: scope.label,
        created_at: input.now,
      })
      .onConflict((conflict) =>
        conflict
          .columns(['tenant_id', 'project_id', 'scope_key'])
          .doUpdateSet({ label: scope.label, created_at: input.now }),
      )
      .execute();
  }
}

/** Take back an Always in this project, so the agent asks again. */
export async function forgetProjectAllow(
  db: Kysely<Database>,
  input: { tenantId: string; projectId: string; key: string },
): Promise<boolean> {
  const result = await db
    .deleteFrom('project_permissions')
    .where('tenant_id', '=', input.tenantId)
    .where('project_id', '=', input.projectId)
    .where('scope_key', '=', input.key)
    .executeTakeFirst();
  return Number(result.numDeletedRows) > 0;
}
