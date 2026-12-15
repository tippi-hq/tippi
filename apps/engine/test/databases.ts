import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { inject } from 'vitest';
import { type Db, openDatabase } from '../src/db/database.js';
import { newId } from '../src/ids.js';

export const DATABASE_KINDS = ['sqlite', 'postgres'] as const;
export type DatabaseKind = (typeof DATABASE_KINDS)[number];

/** A fresh, empty, migrated database of the given kind. */
export async function freshDatabase(kind: DatabaseKind): Promise<Db> {
  if (kind === 'sqlite') {
    const dir = mkdtempSync(join(tmpdir(), 'dotkin-test-'));
    return openDatabase({ kind: 'sqlite', path: join(dir, 'engine.db') });
  }
  const adminUrl = inject('postgresUrl');
  const name = `test_${newId().toLowerCase()}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await admin.query(`create database ${name}`);
  } finally {
    await admin.end();
  }
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  return openDatabase({ kind: 'postgres', url: url.toString() });
}
