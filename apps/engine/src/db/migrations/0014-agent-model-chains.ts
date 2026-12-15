import { type Kysely, sql } from 'kysely';

/**
 * Each agent names its own models, a primary and up to two backups, in place of the shared
 * `smart` and `fast` aliases (decided 2026-12-15). Existing agents keep what their aliases
 * pointed at.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable('agents')
    .addColumn('models', 'text', (c) => c.notNull().defaultTo('[]'))
    .execute();
  const aliases = await sql<{
    tenant_id: string;
    alias: string;
    source_id: string;
    model_id: string;
  }>`
    select tenant_id, alias, source_id, model_id from model_aliases`.execute(db);
  const agents = await sql<{
    id: string;
    tenant_id: string;
    model: string;
    fallback_model: string | null;
  }>`
    select id, tenant_id, model, fallback_model from agents`.execute(db);
  for (const agent of agents.rows) {
    const chain = [agent.model, agent.fallback_model]
      .map((name) =>
        aliases.rows.find((row) => row.tenant_id === agent.tenant_id && row.alias === name),
      )
      .filter((row) => row !== undefined)
      .map((row) => ({ sourceId: row.source_id, modelId: row.model_id }))
      .filter(
        (choice, index, all) =>
          all.findIndex(
            (other) => other.sourceId === choice.sourceId && other.modelId === choice.modelId,
          ) === index,
      );
    await sql`update agents set models = ${JSON.stringify(chain)} where id = ${agent.id}`.execute(
      db,
    );
  }
  await db.schema.alterTable('agents').dropColumn('model').execute();
  await db.schema.alterTable('agents').dropColumn('fallback_model').execute();
  await db.schema.alterTable('usage_records').dropColumn('alias').execute();
  await db.schema.dropTable('model_aliases').execute();
}
