import { type Kysely, SqliteIntrospector, sql } from 'kysely';

/**
 * Agent memory (MEM-1..3). Text is the source of truth; vectors are derived, tagged with the
 * model that made them, and can be rebuilt. Full-text and vector search need database-specific
 * DDL: FTS5 and sqlite-vec blobs on SQLite, a GIN expression index and pgvector on Postgres.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  const sqlite = db.introspection instanceof SqliteIntrospector;
  if (!sqlite) await sql`create extension if not exists vector`.execute(db);

  await db.schema
    .createTable('memories')
    .addColumn('id', 'text', (c) => c.primaryKey())
    .addColumn('tenant_id', 'text', (c) => c.notNull())
    .addColumn('agent_id', 'text')
    .addColumn('kind', 'text', (c) => c.notNull())
    .addColumn('subject', 'text')
    .addColumn('content', 'text', (c) => c.notNull())
    .addColumn('source', 'text', (c) => c.notNull())
    .addColumn('created_at', 'bigint', (c) => c.notNull())
    .addColumn('updated_at', 'bigint', (c) => c.notNull())
    .execute();
  await db.schema
    .createIndex('memories_agent')
    .on('memories')
    .columns(['tenant_id', 'agent_id', 'updated_at'])
    .execute();

  // pgvector's column has no fixed dimension, so a model with another size can be swapped in.
  await db.schema
    .createTable('memory_vectors')
    .addColumn('memory_id', 'text', (c) =>
      c.primaryKey().references('memories.id').onDelete('cascade'),
    )
    .addColumn('model', 'text', (c) => c.notNull())
    .addColumn('embedding', sqlite ? 'blob' : sql`vector`, (c) => c.notNull())
    .addColumn('created_at', 'bigint', (c) => c.notNull())
    .execute();

  if (!sqlite) {
    // Queries must repeat this exact expression for Postgres to use the index.
    await sql`create index memories_search on memories using gin (to_tsvector('english', coalesce(subject, '') || ' ' || content))`.execute(
      db,
    );
    return;
  }
  // A standalone FTS table kept in step by triggers: memories has no stable integer rowid.
  await sql`create virtual table memories_fts using fts5(memory_id unindexed, subject, content, tokenize = 'porter unicode61')`.execute(
    db,
  );
  await sql`create trigger memories_fts_insert after insert on memories begin
    insert into memories_fts (memory_id, subject, content) values (new.id, coalesce(new.subject, ''), new.content);
  end`.execute(db);
  await sql`create trigger memories_fts_update after update of subject, content on memories begin
    delete from memories_fts where memory_id = old.id;
    insert into memories_fts (memory_id, subject, content) values (new.id, coalesce(new.subject, ''), new.content);
  end`.execute(db);
  await sql`create trigger memories_fts_delete after delete on memories begin
    delete from memories_fts where memory_id = old.id;
  end`.execute(db);
}
