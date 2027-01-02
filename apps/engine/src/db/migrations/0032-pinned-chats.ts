import type { Kysely } from 'kysely';

/** A pinned chat stays at the top of its project (#17). */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable('sessions').addColumn('pinned_at', 'bigint').execute();
}
