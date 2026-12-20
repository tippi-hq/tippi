import { type RawBuilder, sql } from 'kysely';
import type { Db } from '../db/database.js';

/** Whose memories a search covers. Each field left out widens it. */
export interface MemoryScope {
  tenantId: string;
  /** One agent's own memories plus those shared with every agent. */
  agentId?: string;
  /** One project's memories. */
  projectId?: string;
  /** With `projectId`: preferences too, which are about the user in every project. */
  aboutYou?: boolean;
}

export interface Neighbour {
  id: string;
  /** Cosine distance: 0 is the same meaning, 1 unrelated. */
  distance: number;
}

/** The database-specific half of memory search: full-text and vector SQL for each dialect. */
export interface MemorySearchSql {
  /** Memories matching any of the words, best match first. */
  keyword(scope: MemoryScope, words: readonly string[], limit: number): Promise<string[]>;
  /** Memories embedded with `model`, nearest to `vector` first. */
  nearest(
    scope: MemoryScope,
    model: string,
    vector: Float32Array,
    limit: number,
  ): Promise<Neighbour[]>;
  /**
   * Store a memory's vector, unless the memory was deleted or its text changed since it was
   * embedded: a stale vector must never overwrite a fresh one.
   */
  saveVector(
    memory: { id: string; subject: string | null; content: string },
    model: string,
    vector: Float32Array,
    now: number,
  ): Promise<void>;
}

const visibleTo = (scope: MemoryScope) => {
  const agent =
    scope.agentId === undefined
      ? sql``
      : sql`and (m.agent_id = ${scope.agentId} or m.agent_id is null)`;
  const project =
    scope.projectId === undefined
      ? sql``
      : scope.aboutYou
        ? sql`and (m.project_id = ${scope.projectId} or m.project_id is null)`
        : sql`and m.project_id = ${scope.projectId}`;
  return sql`${agent} ${project}`;
};

export function memorySearchSql(db: Db): MemorySearchSql {
  const sqlite = db.kind === 'sqlite';
  // sqlite-vec reads float32 blobs; pgvector parses its text form.
  const vectorParam = (vector: Float32Array): RawBuilder<unknown> =>
    sqlite
      ? sql`${new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength)}`
      : sql`${`[${vector.join(',')}]`}::vector`;
  // Must match the expression of the memories_search index.
  const document = sql`to_tsvector('english', coalesce(m.subject, '') || ' ' || m.content)`;

  return {
    async keyword(scope, words, limit) {
      if (words.length === 0) return [];
      const query = sqlite
        ? sql<{ id: string }>`
            select m.id from memories_fts
            join memories m on m.id = memories_fts.memory_id
            where memories_fts match ${words.map((word) => `"${word}"`).join(' OR ')}
              and m.tenant_id = ${scope.tenantId} ${visibleTo(scope)}
            order by bm25(memories_fts, 0, 2, 1), m.id desc
            limit ${limit}`
        : sql<{ id: string }>`
            select m.id from memories m
            where ${document} @@ to_tsquery('english', ${words.join(' | ')})
              and m.tenant_id = ${scope.tenantId} ${visibleTo(scope)}
            order by ts_rank(${document}, to_tsquery('english', ${words.join(' | ')})) desc, m.id desc
            limit ${limit}`;
      const { rows } = await query.execute(db.kysely);
      return rows.map((row) => row.id);
    },

    async nearest(scope, model, vector, limit) {
      const distance = sqlite
        ? sql`vec_distance_cosine(v.embedding, ${vectorParam(vector)})`
        : sql`v.embedding <=> ${vectorParam(vector)}`;
      const { rows } = await sql<Neighbour>`
        select m.id, ${distance} as distance
        from memory_vectors v
        join memories m on m.id = v.memory_id
        where v.model = ${model} and m.tenant_id = ${scope.tenantId} ${visibleTo(scope)}
        order by distance, m.id desc
        limit ${limit}`.execute(db.kysely);
      return rows.map((row) => ({ id: row.id, distance: Number(row.distance) }));
    },

    async saveVector(memory, model, vector, now) {
      await sql`
        insert into memory_vectors (memory_id, model, embedding, created_at)
        select id, ${model}, ${vectorParam(vector)}, cast(${now} as bigint) from memories
        where id = ${memory.id}
          and content = ${memory.content}
          and coalesce(subject, '') = ${memory.subject ?? ''}
        on conflict (memory_id) do update
          set model = excluded.model, embedding = excluded.embedding, created_at = excluded.created_at`.execute(
        db.kysely,
      );
    },
  };
}
