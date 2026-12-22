import { type Kysely, sql } from 'kysely';

/**
 * Artifacts belong to a chat, and each version is its own file (TP-310): `path` names the
 * artifact, `file` is where that version is on disk. Rows without a chat are from the old
 * project-level `artifacts/` folder; the engine moves the files it can at start.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable('artifact_versions').addColumn('session_id', 'text').execute();
  await db.schema
    .alterTable('artifact_versions')
    .addColumn('file', 'text', (c) => c.notNull().defaultTo(''))
    .execute();
  await sql`update artifact_versions set file = path`.execute(db);
  await db.schema
    .createIndex('artifact_versions_session')
    .on('artifact_versions')
    .columns(['session_id'])
    .execute();
}
