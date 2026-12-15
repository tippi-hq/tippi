import {
  type AddModelSource,
  type AvailableModel,
  type ModelAlias,
  type ModelSource,
  ModelSourceKind,
  SOURCE_NAMES,
} from '@dotkin/protocol';
import type { LanguageModel } from 'ai';
import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';
import type { ModelSourceRow } from '../db/schema.js';
import { transaction } from '../db/transaction.js';
import { newId } from '../ids.js';
import type { Vault } from '../secrets/vault.js';
import { DEFAULT_BASE_URLS, defaultAliases } from './catalog.js';
import { listModels } from './discovery.js';
import { languageModel, type SourceConnection } from './providers.js';

export interface ResolvedModel {
  alias: string;
  kind: ModelSource['kind'];
  modelId: string;
  model: LanguageModel;
}

export class UnknownAliasError extends Error {
  constructor(alias: string) {
    super(`No model is set up for "${alias}"`);
    this.name = 'UnknownAliasError';
  }
}

function sourceFromRow(row: ModelSourceRow): ModelSource {
  return {
    id: row.id,
    kind: ModelSourceKind.parse(row.kind),
    name: row.name,
    baseUrl: row.base_url,
    hasSecret: row.secret_id !== null,
    createdAt: Number(row.created_at),
  };
}

/** Model sources (keys, local servers, subscriptions) and the aliases agents refer to (AGT-3). */
export class ModelStore {
  constructor(
    private readonly db: Db,
    private readonly vault: Vault,
    private readonly clock: Clock,
  ) {}

  async listSources(tenantId: string): Promise<ModelSource[]> {
    const rows = await this.db.kysely
      .selectFrom('model_sources')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .orderBy('created_at')
      .execute();
    return rows.map(sourceFromRow);
  }

  /**
   * Add a source after checking it works (the key is accepted, the server answers). The first
   * source also gets the default `smart` and `fast` aliases, so hiring needs no model choice.
   */
  async addSource(tenantId: string, input: AddModelSource): Promise<ModelSource> {
    const apiKey = 'apiKey' in input ? input.apiKey : undefined;
    const baseUrl =
      'baseUrl' in input && input.baseUrl ? input.baseUrl : (DEFAULT_BASE_URLS[input.kind] ?? null);
    const models = await listModels(input.kind, baseUrl, apiKey);
    const now = this.clock.now();
    const id = newId();
    const name = 'name' in input ? input.name : SOURCE_NAMES[input.kind];
    await transaction(this.db, async (tx) => {
      const secretId = apiKey ? await this.vault.put(tx, tenantId, apiKey) : null;
      await tx.db
        .insertInto('model_sources')
        .values({
          id,
          tenant_id: tenantId,
          kind: input.kind,
          name,
          base_url: baseUrl,
          secret_id: secretId,
          created_at: now,
          updated_at: now,
        })
        .execute();
      const existing = await tx.db
        .selectFrom('model_aliases')
        .select('alias')
        .where('tenant_id', '=', tenantId)
        .execute();
      const defaults = defaultAliases(input.kind, models);
      if (existing.length === 0 && defaults) {
        for (const [alias, modelId] of Object.entries(defaults)) {
          await tx.db
            .insertInto('model_aliases')
            .values({
              tenant_id: tenantId,
              alias,
              source_id: id,
              model_id: modelId,
              updated_at: now,
            })
            .execute();
        }
      }
    });
    return {
      id,
      kind: input.kind,
      name,
      baseUrl,
      hasSecret: apiKey !== undefined,
      createdAt: now,
    };
  }

  async removeSource(tenantId: string, id: string): Promise<void> {
    await transaction(this.db, async (tx) => {
      const row = await tx.db
        .selectFrom('model_sources')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('id', '=', id)
        .executeTakeFirst();
      if (!row) return;
      if (row.secret_id) await this.vault.delete(tx, tenantId, row.secret_id);
      await tx.db.deleteFrom('model_aliases').where('source_id', '=', id).execute();
      await tx.db.deleteFrom('model_sources').where('id', '=', id).execute();
    });
  }

  async models(tenantId: string, sourceId: string): Promise<AvailableModel[]> {
    const connection = await this.#connection(tenantId, sourceId);
    return listModels(connection.kind, connection.baseUrl, connection.apiKey);
  }

  async listAliases(tenantId: string): Promise<ModelAlias[]> {
    const rows = await this.db.kysely
      .selectFrom('model_aliases')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .orderBy('alias')
      .execute();
    return rows.map((row) => ({
      alias: row.alias,
      sourceId: row.source_id,
      modelId: row.model_id,
    }));
  }

  async setAlias(tenantId: string, alias: ModelAlias): Promise<void> {
    const now = this.clock.now();
    await this.#connection(tenantId, alias.sourceId);
    await this.db.kysely
      .insertInto('model_aliases')
      .values({
        tenant_id: tenantId,
        alias: alias.alias,
        source_id: alias.sourceId,
        model_id: alias.modelId,
        updated_at: now,
      })
      .onConflict((conflict) =>
        conflict
          .columns(['tenant_id', 'alias'])
          .doUpdateSet({ source_id: alias.sourceId, model_id: alias.modelId, updated_at: now }),
      )
      .execute();
  }

  /** Which source and model an alias points at, without connecting to it. */
  async target(
    tenantId: string,
    alias: string,
  ): Promise<{ alias: string; kind: ModelSource['kind']; modelId: string }> {
    const row = await this.db.kysely
      .selectFrom('model_aliases')
      .innerJoin('model_sources', 'model_sources.id', 'model_aliases.source_id')
      .select(['model_sources.kind', 'model_aliases.model_id'])
      .where('model_aliases.tenant_id', '=', tenantId)
      .where('model_aliases.alias', '=', alias)
      .executeTakeFirst();
    if (!row) throw new UnknownAliasError(alias);
    return { alias, kind: ModelSourceKind.parse(row.kind), modelId: row.model_id };
  }

  /** Turn an alias into a callable model. Credentials stay in the engine. */
  async resolve(tenantId: string, alias: string): Promise<ResolvedModel> {
    const row = await this.db.kysely
      .selectFrom('model_aliases')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('alias', '=', alias)
      .executeTakeFirst();
    if (!row) throw new UnknownAliasError(alias);
    const connection = await this.#connection(tenantId, row.source_id);
    return {
      alias,
      kind: connection.kind,
      modelId: row.model_id,
      model: await languageModel(connection, row.model_id),
    };
  }

  async #connection(tenantId: string, sourceId: string): Promise<SourceConnection> {
    const row = await this.db.kysely
      .selectFrom('model_sources')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', sourceId)
      .executeTakeFirst();
    if (!row) throw new Error(`Model source ${sourceId} not found`);
    return {
      kind: ModelSourceKind.parse(row.kind),
      name: row.name,
      baseUrl: row.base_url,
      apiKey: row.secret_id ? await this.vault.get(tenantId, row.secret_id) : undefined,
    };
  }
}
