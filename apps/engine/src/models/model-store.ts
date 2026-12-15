import {
  type AddModelSource,
  type AvailableModel,
  ModelChoice,
  type ModelSource,
  ModelSourceKind,
  SOURCE_NAMES,
} from '@dotkin/protocol';
import type { LanguageModel } from 'ai';
import { z } from 'zod';
import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';
import { parseJson } from '../db/json.js';
import type { ModelSourceRow } from '../db/schema.js';
import { transaction } from '../db/transaction.js';
import { newId } from '../ids.js';
import type { Vault } from '../secrets/vault.js';
import { DEFAULT_BASE_URLS } from './catalog.js';
import { listModels } from './discovery.js';
import { languageModel, type SourceConnection } from './providers.js';

/** Where a model choice points, without connecting to it. */
export interface ModelTarget {
  sourceId: string;
  kind: ModelSource['kind'];
  modelId: string;
}

export interface ResolvedModel extends ModelTarget {
  model: LanguageModel;
}

/** The model's source was removed since the agent chose it. */
export class MissingSourceError extends Error {
  constructor(sourceId: string) {
    super(`Model source ${sourceId} is not set up`);
    this.name = 'MissingSourceError';
  }
}

const Chain = z.array(ModelChoice);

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

/** Model sources (keys, local servers, subscriptions), and the models agents choose from them (AGT-3). */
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

  /** Add a source after checking it works: the key is accepted, the server answers. */
  async addSource(tenantId: string, input: AddModelSource): Promise<ModelSource> {
    const apiKey = 'apiKey' in input ? input.apiKey : undefined;
    const baseUrl =
      'baseUrl' in input && input.baseUrl ? input.baseUrl : (DEFAULT_BASE_URLS[input.kind] ?? null);
    await listModels(input.kind, baseUrl, apiKey);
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
      await tx.db.deleteFrom('model_sources').where('id', '=', id).execute();
      // Agents move on to their backups; one left with none asks the user for a model.
      const agents = await tx.db
        .selectFrom('agents')
        .select(['id', 'models'])
        .where('tenant_id', '=', tenantId)
        .execute();
      for (const agent of agents) {
        const chain = parseJson(Chain, agent.models, 'agents.models');
        const kept = chain.filter((choice) => choice.sourceId !== id);
        if (kept.length === chain.length) continue;
        await tx.db
          .updateTable('agents')
          .set({ models: JSON.stringify(kept) })
          .where('id', '=', agent.id)
          .execute();
      }
    });
  }

  async models(tenantId: string, sourceId: string): Promise<AvailableModel[]> {
    const connection = await this.#connection(tenantId, sourceId);
    return listModels(connection.kind, connection.baseUrl, connection.apiKey);
  }

  /** For a hire that names no models: the first model of the first source. */
  async defaultChain(tenantId: string): Promise<ModelChoice[]> {
    const [first] = await this.listSources(tenantId);
    if (!first) return [];
    const [model] = await this.models(tenantId, first.id);
    return model ? [{ sourceId: first.id, modelId: model.id }] : [];
  }

  /** Which kind of source a choice points at, without connecting to it. */
  async target(tenantId: string, choice: ModelChoice): Promise<ModelTarget> {
    const row = await this.db.kysely
      .selectFrom('model_sources')
      .select('kind')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', choice.sourceId)
      .executeTakeFirst();
    if (!row) throw new MissingSourceError(choice.sourceId);
    return { ...choice, kind: ModelSourceKind.parse(row.kind) };
  }

  /** Turn a choice into a callable model. Credentials stay in the engine. */
  async resolve(tenantId: string, choice: ModelChoice): Promise<ResolvedModel> {
    const connection = await this.#connection(tenantId, choice.sourceId);
    return {
      ...choice,
      kind: connection.kind,
      model: await languageModel(connection, choice.modelId),
    };
  }

  async #connection(tenantId: string, sourceId: string): Promise<SourceConnection> {
    const row = await this.db.kysely
      .selectFrom('model_sources')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', sourceId)
      .executeTakeFirst();
    if (!row) throw new MissingSourceError(sourceId);
    return {
      kind: ModelSourceKind.parse(row.kind),
      name: row.name,
      baseUrl: row.base_url,
      apiKey: row.secret_id ? await this.vault.get(tenantId, row.secret_id) : undefined,
    };
  }
}
