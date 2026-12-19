import type { Kysely } from 'kysely';

/**
 * Auto and Manual permission modes, set per agent and per chat over an app-wide default, and the
 * user's answers that hold for the rest of a chat (TP-263, decided 2026-12-19). Null modes defer.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  for (const table of ['agents', 'sessions']) {
    await db.schema.alterTable(table).addColumn('permission_mode', 'text').execute();
  }
  await db.schema
    .createTable('chat_permissions')
    .addColumn('id', 'text', (c) => c.primaryKey())
    .addColumn('tenant_id', 'text', (c) => c.notNull())
    .addColumn('session_id', 'text', (c) => c.notNull())
    .addColumn('scope_key', 'text', (c) => c.notNull())
    .addColumn('label', 'text', (c) => c.notNull())
    .addColumn('decision', 'text', (c) => c.notNull())
    .addColumn('created_at', 'bigint', (c) => c.notNull())
    .execute();
  await db.schema
    .createIndex('chat_permissions_scope')
    .on('chat_permissions')
    .columns(['tenant_id', 'session_id', 'scope_key'])
    .unique()
    .execute();
}
