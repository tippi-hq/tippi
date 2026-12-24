import type { Kysely } from 'kysely';

/**
 * A chat can be assigned to another agent (TP-338): the change waiting for the reply under way,
 * as JSON.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable('sessions').addColumn('pending_assignment', 'text').execute();
}
