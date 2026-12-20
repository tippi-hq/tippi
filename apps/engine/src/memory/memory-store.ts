import {
  type Memory,
  MemoryKind,
  MemorySource,
  type NewMemory,
  type UpdateMemory,
} from '@tippi/protocol';
import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';
import { parseJson } from '../db/json.js';
import type { MemoryRow } from '../db/schema.js';
import { transaction } from '../db/transaction.js';
import { newId } from '../ids.js';
import { log } from '../log.js';
import type { Embedder } from './embedder.js';
import { fuseRankings, searchWords } from './ranking.js';
import { type MemoryScope, type MemorySearchSql, memorySearchSql } from './search-sql.js';

/** Vector neighbours further than this (cosine distance) are unrelated and left out. */
const MAX_DISTANCE = 0.8;
/** How long a search waits for the embedder before answering with keyword hits alone. */
const EMBED_WAIT_MS = 3000;
const BACKFILL_BATCH = 32;

export interface RememberInput extends Omit<NewMemory, 'projectId'> {
  tenantId: string;
  /** Where it was learned. Preferences are kept for every project instead. */
  projectId: string;
  source: MemorySource;
}

/** Preferences are about the user wherever they work; the rest belongs to one project. */
const projectOf = (kind: Memory['kind'], projectId: string | null) =>
  kind === 'preference' ? null : projectId;

function memoryFromRow(row: MemoryRow): Memory {
  return {
    id: row.id,
    agentId: row.agent_id,
    projectId: row.project_id,
    kind: MemoryKind.parse(row.kind),
    subject: row.subject,
    content: row.content,
    source: parseJson(MemorySource, row.source, 'memories.source'),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

/** The text a memory is embedded from. */
const embeddingText = (memory: Pick<Memory, 'subject' | 'content'>) =>
  memory.subject ? `${memory.subject}: ${memory.content}` : memory.content;

/**
 * What agents remember (MEM-1), editable by the user (MEM-2), found by hybrid keyword and
 * vector search (MEM-3). Text is the source of truth: while the embedder is unavailable, search
 * uses keywords alone and missing vectors are filled in once it loads.
 */
export class MemoryStore {
  readonly #sql: MemorySearchSql;
  #backfill: Promise<void> | undefined;
  /** Some memories may lack a vector: true at start, and after any embedding failure. */
  #needsBackfill = true;
  #embedderUp: boolean | undefined;
  #closed = false;

  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly embedder: Embedder,
    private readonly embedWaitMs = EMBED_WAIT_MS,
  ) {
    this.#sql = memorySearchSql(db);
  }

  /**
   * Save a memory. Saving the same text again for the same agent, in the same project, returns
   * the existing one.
   */
  async remember(input: RememberInput): Promise<Memory> {
    const projectId = projectOf(input.kind, input.projectId);
    const memory = await transaction(this.db, async (tx) => {
      const existing = await tx.db
        .selectFrom('memories')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('agent_id', input.agentId === null ? 'is' : '=', input.agentId)
        .where('project_id', projectId === null ? 'is' : '=', projectId)
        .where('content', '=', input.content)
        .executeTakeFirst();
      if (existing) return memoryFromRow(existing);
      const now = this.clock.now();
      const row: MemoryRow = {
        id: newId(),
        tenant_id: input.tenantId,
        agent_id: input.agentId,
        project_id: projectId,
        kind: input.kind,
        subject: input.subject ?? null,
        content: input.content,
        source: JSON.stringify(input.source),
        created_at: now,
        updated_at: now,
      };
      await tx.db.insertInto('memories').values(row).execute();
      return memoryFromRow(row);
    });
    await this.#embedAndSave([memory]);
    return memory;
  }

  /** Newest first, within the scope. */
  async list(scope: MemoryScope, limit: number): Promise<Memory[]> {
    let select = this.db.kysely
      .selectFrom('memories')
      .selectAll()
      .where('tenant_id', '=', scope.tenantId)
      .orderBy('updated_at', 'desc')
      .orderBy('id', 'desc')
      .limit(limit);
    const { agentId, projectId } = scope;
    if (agentId !== undefined) {
      select = select.where((eb) =>
        eb.or([eb('agent_id', '=', agentId), eb('agent_id', 'is', null)]),
      );
    }
    if (projectId !== undefined) {
      select = select.where((eb) =>
        scope.aboutYou
          ? eb.or([eb('project_id', '=', projectId), eb('project_id', 'is', null)])
          : eb('project_id', '=', projectId),
      );
    }
    return (await select.execute()).map(memoryFromRow);
  }

  /** Forget everything learned in a project. Preferences, about the user, stay. */
  async clearProject(tenantId: string, projectId: string): Promise<void> {
    await this.db.kysely
      .deleteFrom('memories')
      .where('tenant_id', '=', tenantId)
      .where('project_id', '=', projectId)
      .execute();
  }

  async get(tenantId: string, id: string): Promise<Memory | undefined> {
    const row = await this.db.kysely
      .selectFrom('memories')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id)
      .executeTakeFirst();
    return row ? memoryFromRow(row) : undefined;
  }

  /**
   * Apply the user's change (MEM-2). Agents only add memories; edits are always the user's.
   * `fallbackProject` is where a preference goes when it becomes a fact and names no project.
   */
  async update(
    tenantId: string,
    id: string,
    change: UpdateMemory,
    fallbackProject: string,
  ): Promise<Memory | undefined> {
    const current = await this.get(tenantId, id);
    if (!current) return undefined;
    const kind = change.kind ?? current.kind;
    const updated: Memory = {
      ...current,
      agentId: change.agentId === undefined ? current.agentId : change.agentId,
      projectId: projectOf(kind, change.projectId ?? current.projectId ?? fallbackProject),
      kind,
      subject: change.subject === undefined ? current.subject : change.subject,
      content: change.content ?? current.content,
      source: { ...current.source, userEdited: true },
      updatedAt: this.clock.now(),
    };
    const textChanged = updated.content !== current.content || updated.subject !== current.subject;
    await transaction(this.db, async (tx) => {
      await tx.db
        .updateTable('memories')
        .set({
          agent_id: updated.agentId,
          project_id: updated.projectId,
          kind: updated.kind,
          subject: updated.subject,
          content: updated.content,
          source: JSON.stringify(updated.source),
          updated_at: updated.updatedAt,
        })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', id)
        .execute();
      if (textChanged) {
        await tx.db.deleteFrom('memory_vectors').where('memory_id', '=', id).execute();
      }
    });
    if (textChanged) await this.#embedAndSave([updated]);
    return updated;
  }

  /** Forget a memory. False if there was none. Its vector goes with it. */
  async delete(tenantId: string, id: string): Promise<boolean> {
    const result = await this.db.kysely
      .deleteFrom('memories')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id)
      .executeTakeFirst();
    return result.numDeletedRows > 0n;
  }

  /**
   * Hybrid search (MEM-3): keyword hits and nearest vectors, merged by reciprocal rank fusion,
   * within the scope. An empty query lists.
   */
  async search(scope: MemoryScope, query: string, limit: number): Promise<Memory[]> {
    const words = searchWords(query);
    if (words.length === 0) return this.list(scope, limit);
    const { tenantId } = scope;
    const pool = limit * 4;
    const [keywordIds, vectorIds] = await Promise.all([
      this.#sql.keyword(scope, words, pool),
      this.#nearest(scope, query, pool),
    ]);
    const ids = fuseRankings([keywordIds, vectorIds]).slice(0, limit);
    if (ids.length === 0) return [];
    const rows = await this.db.kysely
      .selectFrom('memories')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', 'in', ids)
      .execute();
    const byId = new Map(rows.map((row) => [row.id, memoryFromRow(row)]));
    return ids.flatMap((id) => byId.get(id) ?? []);
  }

  /** Embed every memory that has no vector from the current model. */
  async backfill(): Promise<void> {
    while (!this.#closed) {
      const rows = await this.db.kysely
        .selectFrom('memories as m')
        .leftJoin('memory_vectors as v', (join) =>
          join.onRef('v.memory_id', '=', 'm.id').on('v.model', '=', this.embedder.model),
        )
        .select(['m.id', 'm.subject', 'm.content'])
        .where('v.memory_id', 'is', null)
        .orderBy('m.id')
        .limit(BACKFILL_BATCH)
        .execute();
      if (rows.length === 0) return;
      const vectors = await this.embedder.embed(rows.map(embeddingText));
      await this.#saveVectors(rows, vectors);
      if (rows.length < BACKFILL_BATCH) return;
    }
  }

  /** Stop background work. Call before closing the database. */
  async close(): Promise<void> {
    this.#closed = true;
    await this.#backfill;
  }

  async #nearest(scope: MemoryScope, query: string, limit: number): Promise<string[]> {
    const vectors = await this.#tryEmbed([query]);
    const vector = vectors?.[0];
    if (!vector) return [];
    const neighbours = await this.#sql.nearest(scope, this.embedder.model, vector, limit);
    return neighbours.filter((n) => n.distance <= MAX_DISTANCE).map((n) => n.id);
  }

  async #embedAndSave(memories: readonly Pick<Memory, 'id' | 'subject' | 'content'>[]) {
    const vectors = await this.#tryEmbed(memories.map(embeddingText));
    if (vectors) await this.#saveVectors(memories, vectors);
  }

  async #saveVectors(
    memories: readonly Pick<Memory, 'id' | 'subject' | 'content'>[],
    vectors: readonly Float32Array[],
  ) {
    const now = this.clock.now();
    for (const [index, memory] of memories.entries()) {
      const vector = vectors[index];
      if (vector) await this.#sql.saveVector(memory, this.embedder.model, vector, now);
    }
  }

  /**
   * Vectors for the texts, or undefined if the embedder fails or is still loading after
   * `embedWaitMs` (e.g. a first download). Keyword search covers the gap; once the embedder
   * works, a background backfill embeds whatever was missed.
   */
  async #tryEmbed(texts: readonly string[]): Promise<Float32Array[] | undefined> {
    const embedded = this.embedder.embed(texts).then(
      (vectors) => {
        this.#embedderUp = true;
        this.#startBackfill();
        return vectors;
      },
      (error: unknown) => {
        if (this.#embedderUp !== false) log.error('memory.embedder_unavailable', error);
        this.#embedderUp = false;
        this.#needsBackfill = true;
        return undefined;
      },
    );
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<undefined>((resolve) => {
      timer = setTimeout(resolve, this.embedWaitMs, undefined);
    });
    try {
      const vectors = await Promise.race([embedded, timedOut]);
      if (!vectors) this.#needsBackfill = true;
      return vectors;
    } finally {
      clearTimeout(timer);
    }
  }

  #startBackfill(): void {
    if (!this.#needsBackfill || this.#backfill || this.#closed) return;
    this.#needsBackfill = false;
    this.#backfill = this.backfill()
      .catch((error: unknown) => {
        this.#needsBackfill = true;
        log.error('memory.backfill_failed', error);
      })
      .finally(() => {
        this.#backfill = undefined;
      });
  }
}
