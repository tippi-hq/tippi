import type { Kysely } from 'kysely';

/** A monthly spending cap per agent (SAFE-3). */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable('agents')
    .addColumn('monthly_limit', 'text', (c) => c.notNull().defaultTo('{}'))
    .execute();
}
