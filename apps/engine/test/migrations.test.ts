import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Kysely, sql } from 'kysely';
import { Migrator } from 'kysely/migration';
import { describe, expect, it } from 'vitest';
import { type DatabaseConfig, type Db, migrations, openDatabase } from '../src/db/database.js';
import { nodeSqliteDialect } from '../src/db/sqlite.js';
import { DATABASE_KINDS, type DatabaseKind, freshDatabase } from './databases.js';

describe.each(DATABASE_KINDS)('migration 0026: default tools (%s)', (kind) => {
  it('gives hired agents the default tools, unless the user changed theirs', async () => {
    const { db, config } = await reopenable(kind);
    const agent = (id: string, role: string | null, tools: string[]) => sql`
      insert into agents (id, tenant_id, role_id, name, job_description, access, manager, models,
        status, created_at, updated_at)
      values (${id}, 't', ${role}, 'Agent', 'Job',
        ${JSON.stringify({ connectors: ['gmail'], tools })}, 'user', '[]', 'active', 0, 0)`;
    await agent('coder', 'software-engineer', ['memory', 'files', 'shell', 'coding']).execute(
      db.kysely,
    );
    await agent('inbox', 'inbox-manager', ['memory']).execute(db.kysely);
    await agent('no-role', null, []).execute(db.kysely);
    await agent('old-role', 'inbox-intern', ['memory', 'web']).execute(db.kysely);
    await agent('retired', 'researcher', ['memory', 'web', 'files', 'browser']).execute(db.kysely);
    await agent('switched-off', 'researcher', ['memory', 'web']).execute(db.kysely);
    await agent('switched-on', 'inbox-manager', ['memory', 'files']).execute(db.kysely);
    await sql`delete from kysely_migration where name = '0026-default-tools'`.execute(db.kysely);
    await db.close();

    const reopened = await openDatabase(config);
    const { rows } = await sql<{ id: string; access: string }>`
      select id, access from agents`.execute(reopened.kysely);
    await reopened.close();
    const access = Object.fromEntries(rows.map((row) => [row.id, JSON.parse(row.access)]));
    const defaults = ['memory', 'web', 'files', 'shell', 'coding'];
    expect(access).toEqual({
      coder: { connectors: ['gmail'], tools: defaults },
      inbox: { connectors: ['gmail'], tools: defaults },
      'no-role': { connectors: ['gmail'], tools: defaults },
      'old-role': { connectors: ['gmail'], tools: defaults },
      retired: { connectors: ['gmail'], tools: [...defaults, 'browser'] },
      'switched-off': { connectors: ['gmail'], tools: ['memory', 'web'] },
      'switched-on': { connectors: ['gmail'], tools: ['memory', 'files'] },
    });
  });
});

describe('migration 0021: projects', () => {
  it('turns each tenant’s first workspace into General, with its agents, connectors and memory', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'tippi-migration-')), 'engine.db');
    const db = new Kysely<unknown>({ dialect: nodeSqliteDialect(path) });
    const migrator = new Migrator({
      db,
      provider: { getMigrations: async () => migrations },
      allowUnorderedMigrations: true,
    });
    try {
      expect((await migrator.migrateTo('0020-archived-chats')).error).toBeUndefined();
      // Two first hires at once made t3 two workspaces in the same millisecond.
      await sql`insert into workspaces (id, tenant_id, name, created_at, updated_at)
        values ('w1', 't', 'Workspace', 1, 1), ('w2', 't', 'Later', 2, 2),
        ('w3', 't3', 'Workspace', 1, 1), ('w4', 't3', 'Workspace 2', 1, 1),
        ('w5', 't3', 'Workspace', 2, 2), ('w6', 't3', 'workspace', 3, 3)`.execute(db);
      await sql`insert into agents (id, tenant_id, workspace_id, name, job_description, access,
        manager, status, created_at, updated_at) values
        ('a1', 't', 'w1', 'Ada', '', '{}', 'user', 'active', 1, 1),
        ('a2', 't', 'w1', 'Gone', '', '{}', 'user', 'fired', 1, 1)`.execute(db);
      await sql`insert into connectors (id, tenant_id, kind, key, name, status, config,
        permissions, created_at, updated_at) values
        ('c1', 't', 'composio', 'gmail', 'Gmail', 'active', '{}', '{}', 1, 1)`.execute(db);
      await sql`insert into memories (id, tenant_id, kind, content, source, created_at,
        updated_at) values ('m1', 't', 'fact', 'Launch Friday', '{}', 1, 1),
        ('m2', 't', 'preference', 'Short answers', '{}', 1, 1),
        ('m3', 't2', 'fact', 'Kept before hiring anyone', '{}', 1, 1)`.execute(db);

      expect((await migrator.migrateToLatest()).error).toBeUndefined();
      const projects = await sql<{ id: string; name: string; is_default: number }>`
        select id, name, is_default from projects where tenant_id = 't' order by created_at`.execute(
        db,
      );
      expect(projects.rows).toEqual([
        { id: 'w1', name: 'General', is_default: 1 },
        { id: 'w2', name: 'Later', is_default: 0 },
      ]);
      const twins = await sql`select id, name, is_default from projects where tenant_id = 't3'
        order by id`.execute(db);
      expect(twins.rows).toEqual([
        { id: 'w3', name: 'General', is_default: 1 },
        { id: 'w4', name: 'Workspace 2', is_default: 0 },
        { id: 'w5', name: 'Workspace', is_default: 0 },
        { id: 'w6', name: 'workspace 3', is_default: 0 },
      ]);
      const agents = await sql`select project_id, agent_id from project_agents`.execute(db);
      expect(agents.rows).toEqual([{ project_id: 'w1', agent_id: 'a1' }]);
      const connectors = await sql`select project_id, connector_id from project_connectors`.execute(
        db,
      );
      expect(connectors.rows).toEqual([{ project_id: 'w1', connector_id: 'c1' }]);
      const memories = await sql`select id, project_id from memories order by id`.execute(db);
      const [general] = (
        await sql<{ id: string }>`select id from projects
          where tenant_id = 't2' and is_default = 1 and name = 'General'`.execute(db)
      ).rows;
      // A tenant with no workspace yet gets General, so its facts belong to a project.
      expect(memories.rows).toEqual([
        { id: 'm1', project_id: 'w1' },
        { id: 'm2', project_id: null },
        { id: 'm3', project_id: general?.id },
      ]);
      expect(general).toBeDefined();
    } finally {
      await db.destroy();
    }
  });
});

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

describe('migration 0027: one preferences row', () => {
  it('puts each choice in the one row, and leaves the old rows for an older engine', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'tippi-migration-')), 'engine.db');
    const db = new Kysely<unknown>({ dialect: nodeSqliteDialect(path) });
    const migrator = new Migrator({
      db,
      provider: { getMigrations: async () => migrations },
      allowUnorderedMigrations: true,
    });
    try {
      expect((await migrator.migrateTo('0026-default-tools')).error).toBeUndefined();
      await sql`insert into settings (tenant_id, key, value, updated_at) values
        ('t', 'preferences.textSize', '"large"', 5), ('t', 'preferences.sendWith', '{', 7),
        ('u', 'preferences.sendWith', '"meta-enter"', 3), ('u', 'other', '1', 1)`.execute(db);

      expect((await migrator.migrateToLatest()).error).toBeUndefined();
      const { rows } = await sql`
        select tenant_id, value, updated_at from settings where key = 'preferences'
        order by tenant_id`.execute(db);
      expect(rows).toEqual([
        { tenant_id: 't', value: '{"textSize":"large"}', updated_at: 7 },
        { tenant_id: 'u', value: '{"sendWith":"meta-enter"}', updated_at: 3 },
      ]);
      const old = await sql`select key from settings where key like 'preferences.%'`.execute(db);
      expect(old.rows).toHaveLength(3);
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
