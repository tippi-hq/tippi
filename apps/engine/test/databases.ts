import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'kysely';
import pg from 'pg';
import { inject } from 'vitest';
import { type Db, migrations, openDatabase } from '../src/db/database.js';
import { newId } from '../src/ids.js';

export type DatabaseKind = 'sqlite' | 'postgres';
/** Every kind the engine uses here: on Windows it only runs as the app, which has SQLite. */
export const DATABASE_KINDS: DatabaseKind[] =
  process.platform === 'win32' ? ['sqlite'] : ['sqlite', 'postgres'];

/**
 * Postgres databases a test in this file has closed, ready to be emptied for the next.
 * Creating a database per test wrote gigabytes of WAL per run, and the checkpoints that
 * followed stalled CI for seconds at a time (TP-303).
 */
const closed: string[] = [];

/** A fresh, empty, migrated database of the given kind. */
export async function freshDatabase(kind: DatabaseKind): Promise<Db> {
  if (kind === 'sqlite') {
    const dir = mkdtempSync(join(tmpdir(), 'tippi-test-'));
    return openDatabase({ kind: 'sqlite', path: join(dir, 'engine.db') });
  }
  const reused = closed.pop();
  const name = reused ?? (await createDatabase());
  const url = new URL(inject('postgresUrl'));
  url.pathname = `/${name}`;
  const db = await openDatabase({ kind: 'postgres', url: url.toString() });
  if (reused) await empty(db);
  return {
    ...db,
    close: async () => {
      await db.close();
      closed.push(name);
    },
  };
}

async function createDatabase(): Promise<string> {
  const name = `test_${newId().toLowerCase()}`;
  const admin = new pg.Client({ connectionString: inject('postgresUrl') });
  await admin.connect();
  try {
    await admin.query(`create database ${name}`);
  } finally {
    await admin.end();
  }
  return name;
}

/** Back to how migrating an empty database leaves it. */
async function empty(db: Db): Promise<void> {
  const { rows } = await sql<{ name: string }>`
    select tablename as name from pg_tables
    where schemaname = 'public' and tablename not like 'kysely_migration%'`.execute(db.kysely);
  const tables = sql.join(rows.map((row) => sql.id(row.name)));
  await sql`truncate ${tables} restart identity cascade`.execute(db.kysely);
  // A test may record migrations from a newer engine; a fresh database knows only these.
  const known = sql.join(Object.keys(migrations));
  await sql`delete from kysely_migration where name not in (${known})`.execute(db.kysely);
}
