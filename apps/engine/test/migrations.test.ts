import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Kysely, sql } from 'kysely';
import { Migrator } from 'kysely/migration';
import { describe, expect, it } from 'vitest';
import { type DatabaseConfig, type Db, migrations, openDatabase } from '../src/db/database.js';
import { nodeSqliteDialect } from '../src/db/sqlite.js';
import { DATABASE_KINDS, type DatabaseKind, freshDatabase } from './databases.js';

describe('migration 0017: chat read state', () => {
  it('starts every existing chat as read', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'tippi-migration-')), 'engine.db');
    const db = new Kysely<unknown>({ dialect: nodeSqliteDialect(path) });
    const migrator = new Migrator({
      db,
      provider: { getMigrations: async () => migrations },
      allowUnorderedMigrations: true,
    });
    try {
      expect(
        (await migrator.migrateTo('0016-scheduled-job-undo-and-run-now')).error,
      ).toBeUndefined();
      await sql`insert into sessions (id, tenant_id, workspace_id, agent_id, title, created_at,
        updated_at) values ('s', 't', 'w', 'a', 'Chat', 1, 42)`.execute(db);

      expect((await migrator.migrateToLatest()).error).toBeUndefined();
      const rows = await sql<{ seen_at: number }>`select seen_at from sessions`.execute(db);
      expect(rows.rows.map((row) => Number(row.seen_at))).toEqual([42]);
    } finally {
      await db.destroy();
    }
  });
});

describe('migration 0014: agent model chains', () => {
  it('gives each agent the models its aliases pointed at', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'tippi-migration-')), 'engine.db');
    const db = new Kysely<unknown>({ dialect: nodeSqliteDialect(path) });
    const migrator = new Migrator({
      db,
      provider: { getMigrations: async () => migrations },
      allowUnorderedMigrations: true,
    });
    try {
      expect((await migrator.migrateTo('0013-remove-pause-all')).error).toBeUndefined();
      await sql`insert into model_aliases (tenant_id, alias, source_id, model_id, updated_at) values
        ('t', 'smart', 'S1', 'claude-opus-5-5', 0), ('t', 'fast', 'S1', 'claude-haiku-5-5', 0)`.execute(
        db,
      );
      const agent = (id: string, model: string, fallback: string | null) => sql`
        insert into agents (id, tenant_id, workspace_id, name, job_description, access, manager,
          model, fallback_model, status, created_at, updated_at)
        values (${id}, 't', 'w', 'Agent', 'Job', '{}', 'user', ${model}, ${fallback}, 'active', 0, 0)`;
      await agent('both', 'smart', 'fast').execute(db);
      await agent('same', 'smart', 'smart').execute(db);
      await agent('unset', 'missing', null).execute(db);

      expect((await migrator.migrateToLatest()).error).toBeUndefined();
      const rows = await sql<{ id: string; models: string }>`
        select id, models from agents order by id`.execute(db);
      const chains = Object.fromEntries(rows.rows.map((row) => [row.id, JSON.parse(row.models)]));
      expect(chains).toEqual({
        both: [
          { sourceId: 'S1', modelId: 'claude-opus-5-5' },
          { sourceId: 'S1', modelId: 'claude-haiku-5-5' },
        ],
        same: [{ sourceId: 'S1', modelId: 'claude-opus-5-5' }],
        unset: [],
      });
    } finally {
      await db.destroy();
    }
  });
});

/** A migrated database, and how to open it again. */
async function reopenable(kind: DatabaseKind): Promise<{ db: Db; config: DatabaseConfig }> {
  if (kind === 'postgres') {
    const db = await freshDatabase(kind);
    return { db, config: { kind, url: db.url ?? '' } };
  }
  const path = join(mkdtempSync(join(tmpdir(), 'tippi-migration-')), 'engine.db');
  return { db: await openDatabase({ kind, path }), config: { kind, path } };
}

describe.each(DATABASE_KINDS)('after an update rolls back (%s)', (kind) => {
  it('an older engine opens a database a newer one migrated', async () => {
    const { db, config } = await reopenable(kind);
    await sql`insert into kysely_migration (name, timestamp)
      values ('9999-from-a-newer-engine', ${new Date().toISOString()})`.execute(db.kysely);
    await db.close();

    const reopened = await openDatabase(config);
    const { rows } = await sql<{ name: string }>`select name from kysely_migration`.execute(
      reopened.kysely,
    );
    await reopened.close();
    expect(rows.map((row) => row.name)).toContain('9999-from-a-newer-engine');
  });
});
