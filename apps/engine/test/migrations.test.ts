import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Kysely, sql } from 'kysely';
import { Migrator } from 'kysely/migration';
import { describe, expect, it } from 'vitest';
import { migrations } from '../src/db/database.js';
import { nodeSqliteDialect } from '../src/db/sqlite.js';

describe('migration 0014: agent model chains', () => {
  it('gives each agent the models its aliases pointed at', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'dotkin-migration-')), 'engine.db');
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
