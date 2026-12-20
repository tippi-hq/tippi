import { type Kysely, sql } from 'kysely';
import { newId } from '../../ids.js';

/**
 * Projects (TP-280). Workspaces are called projects, and a tenant can have many. Agents and
 * connector accounts are app-wide and switched on per project; facts, people and business
 * memories belong to a project, while preferences stay about the user. What each tenant had
 * moves into its default project, General.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable('workspaces').renameTo('projects').execute();
  for (const table of ['tasks', 'agents', 'sessions', 'artifact_versions', 'scheduled_jobs']) {
    await db.schema.alterTable(table).renameColumn('workspace_id', 'project_id').execute();
  }

  await db.schema
    .alterTable('projects')
    .addColumn('icon', 'text', (c) => c.notNull().defaultTo('folder'))
    .execute();
  await db.schema
    .alterTable('projects')
    .addColumn('instructions', 'text', (c) => c.notNull().defaultTo(''))
    .execute();
  await db.schema
    .alterTable('projects')
    .addColumn('models', 'text', (c) => c.notNull().defaultTo('[]'))
    .execute();
  await db.schema
    .alterTable('projects')
    .addColumn('is_default', 'integer', (c) => c.notNull().defaultTo(0))
    .execute();
  await db.schema.alterTable('projects').addColumn('archived_at', 'bigint').execute();
  // Until now each tenant had one project, made with its first agent; two hires at once could
  // make two in the same millisecond, and only one may become General.
  await sql`update projects set is_default = 1, name = 'General'
    where id = (select other.id from projects other where other.tenant_id = projects.tenant_id
      order by other.created_at, other.id limit 1)`.execute(db);
  // A tenant that kept memories or connectors before hiring anyone had no workspace: it gets
  // General now, so what it kept has a project to belong to.
  const now = Date.now();
  const without = await sql<{ tenant_id: string }>`select distinct tenant_id from (
      select tenant_id from memories union select tenant_id from connectors
      union select tenant_id from announcements) kept
    where tenant_id not in (select tenant_id from projects)`.execute(db);
  for (const { tenant_id } of without.rows) {
    await sql`insert into projects (id, tenant_id, name, is_default, created_at, updated_at)
      values (${newId()}, ${tenant_id}, 'General', 1, ${now}, ${now})`.execute(db);
  }
  // Names are unique from here on; workspaces made by hires at once could share one.
  const named = await sql<{ id: string; tenant_id: string; name: string }>`
    select id, tenant_id, name from projects order by tenant_id, is_default desc, created_at, id`.execute(
    db,
  );
  const taken = new Map<string, Set<string>>();
  for (const row of named.rows) {
    const names = taken.get(row.tenant_id) ?? new Set<string>();
    taken.set(row.tenant_id, names);
    let name = row.name;
    for (let n = 2; names.has(name.toLowerCase()); n += 1) name = `${row.name} ${n}`;
    names.add(name.toLowerCase());
    if (name !== row.name) {
      await sql`update projects set name = ${name} where id = ${row.id}`.execute(db);
    }
  }
  await sql`create unique index projects_name on projects (tenant_id, lower(name))`.execute(db);

  await db.schema
    .createTable('project_agents')
    .addColumn('tenant_id', 'text', (c) => c.notNull())
    .addColumn('project_id', 'text', (c) => c.notNull())
    .addColumn('agent_id', 'text', (c) => c.notNull())
    .addColumn('created_at', 'bigint', (c) => c.notNull())
    .addPrimaryKeyConstraint('project_agents_pk', ['project_id', 'agent_id'])
    .execute();
  await db.schema
    .createIndex('project_agents_agent')
    .on('project_agents')
    .columns(['tenant_id', 'agent_id'])
    .execute();
  await sql`insert into project_agents (tenant_id, project_id, agent_id, created_at)
    select tenant_id, project_id, id, created_at from agents where status != 'fired'`.execute(db);
  await db.schema.alterTable('agents').dropColumn('project_id').execute();

  await db.schema
    .createTable('project_connectors')
    .addColumn('tenant_id', 'text', (c) => c.notNull())
    .addColumn('project_id', 'text', (c) => c.notNull())
    .addColumn('connector_id', 'text', (c) => c.notNull())
    .addColumn('created_at', 'bigint', (c) => c.notNull())
    .addPrimaryKeyConstraint('project_connectors_pk', ['project_id', 'connector_id'])
    .execute();
  await db.schema
    .createIndex('project_connectors_connector')
    .on('project_connectors')
    .columns(['tenant_id', 'connector_id'])
    .execute();
  await sql`insert into project_connectors (tenant_id, project_id, connector_id, created_at)
    select connectors.tenant_id, projects.id, connectors.id, connectors.created_at
    from connectors join projects on projects.tenant_id = connectors.tenant_id and projects.is_default = 1`.execute(
    db,
  );

  // Folders on this Mac outside ~/tippi that a project's agents may work in, by absolute path.
  await db.schema
    .createTable('project_folders')
    .addColumn('id', 'text', (c) => c.primaryKey())
    .addColumn('tenant_id', 'text', (c) => c.notNull())
    .addColumn('project_id', 'text', (c) => c.notNull())
    .addColumn('path', 'text', (c) => c.notNull())
    .addColumn('created_at', 'bigint', (c) => c.notNull())
    .execute();
  await db.schema
    .createIndex('project_folders_path')
    .on('project_folders')
    .columns(['project_id', 'path'])
    .unique()
    .execute();

  // An app can now be connected more than once, as accounts the user tells apart by a label.
  await db.schema.dropIndex('connectors_tenant_key').execute();
  await db.schema
    .createIndex('connectors_key')
    .on('connectors')
    .columns(['tenant_id', 'key'])
    .execute();
  await db.schema
    .alterTable('connectors')
    .addColumn('label', 'text', (c) => c.notNull().defaultTo(''))
    .execute();

  await db.schema.alterTable('memories').addColumn('project_id', 'text').execute();
  await sql`update memories set project_id = (
      select id from projects where projects.tenant_id = memories.tenant_id and projects.is_default = 1)
    where kind != 'preference'`.execute(db);
  await db.schema
    .createIndex('memories_project')
    .on('memories')
    .columns(['tenant_id', 'project_id'])
    .execute();

  // A team's news stays in the project it was announced in.
  await db.schema.alterTable('announcements').addColumn('project_id', 'text').execute();
  await sql`update announcements set project_id = (
      select id from projects where projects.tenant_id = announcements.tenant_id and projects.is_default = 1)`.execute(
    db,
  );

  // Archiving a project pauses its jobs; unarchiving resumes only the ones it paused.
  await db.schema
    .alterTable('scheduled_jobs')
    .addColumn('paused_by_archive', 'integer', (c) => c.notNull().defaultTo(0))
    .execute();
  await db.schema
    .createIndex('scheduled_jobs_project')
    .on('scheduled_jobs')
    .columns(['tenant_id', 'project_id'])
    .execute();
  await db.schema
    .createIndex('sessions_project')
    .on('sessions')
    .columns(['tenant_id', 'project_id', 'updated_at'])
    .execute();
}
