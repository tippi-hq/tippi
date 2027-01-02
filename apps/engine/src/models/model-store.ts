import {
  type AddModelSource,
  type AvailableModel,
  ModelChoice,
  type ModelSource,
  ModelSourceKind,
  SOURCE_NAMES,
} from '@tippi/protocol';
import type { LanguageModel } from 'ai';
import type { Kysely } from 'kysely';
import { z } from 'zod';
import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';
import { parseJson } from '../db/json.js';
import type { Database, ModelSourceRow } from '../db/schema.js';
import { transaction } from '../db/transaction.js';
import { newId } from '../ids.js';
import type { SignInSandbox } from '../sandbox/sandbox.js';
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

/** The default model asked for is not one the source offers. */
export class UnknownModelError extends Error {
  constructor(modelId: string) {
    super(`The source does not offer ${modelId}`);
    this.name = 'UnknownModelError';
  }
}

const Chain = z.array(ModelChoice);
const DEFAULT_MODEL_SETTING = 'default-model';

/** The key and address a source would connect with. */
function connectionOf(input: AddModelSource) {
  const apiKey = 'apiKey' in input ? input.apiKey : undefined;
  const baseUrl =
    'baseUrl' in input && input.baseUrl ? input.baseUrl : (DEFAULT_BASE_URLS[input.kind] ?? null);
  return { apiKey, baseUrl };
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

/** Model sources (keys, local servers, subscriptions), and the models agents choose from them (AGT-3). */
export class ModelStore {
  constructor(
    private readonly db: Db,
    private readonly vault: Vault,
    private readonly clock: Clock,
    private readonly sandbox: SignInSandbox,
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
   * Add a source after checking it works: the key is accepted, the server answers. Aborting
   * `signal` before it is saved saves nothing.
   */
  async addSource(
    tenantId: string,
    input: AddModelSource,
    signal?: AbortSignal,
  ): Promise<ModelSource> {
    const { apiKey, baseUrl } = connectionOf(input);
    const offered = await this.#offered(input.kind, baseUrl, apiKey);
    signal?.throwIfAborted();
    const defaultModelId = 'apiKey' in input ? input.defaultModelId : undefined;
    if (defaultModelId && !offered.some((model) => model.id === defaultModelId)) {
      throw new UnknownModelError(defaultModelId);
    }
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
      if (defaultModelId) {
        const value = JSON.stringify({ sourceId: id, modelId: defaultModelId });
        await tx.db
          .insertInto('settings')
          .values({ tenant_id: tenantId, key: DEFAULT_MODEL_SETTING, value, updated_at: now })
          .onConflict((conflict) =>
            conflict.columns(['tenant_id', 'key']).doUpdateSet({ value, updated_at: now }),
          )
          .execute();
      }
      // Sealing the key can wait on the keychain. Throwing here rolls everything back.
      signal?.throwIfAborted();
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

  /** The models a source would offer, checked without saving it (MOD-1). */
  async verify(input: AddModelSource): Promise<AvailableModel[]> {
    const { apiKey, baseUrl } = connectionOf(input);
    return this.#offered(input.kind, baseUrl, apiKey);
  }

  async removeSource(tenantId: string, id: string): Promise<void> {
    const source = (await this.listSources(tenantId)).find((each) => each.id === id);
    // tippi keeps this sign-in itself. The other CLIs' are the user's own, and stay. It goes
    // first: if that fails or tippi quits, the source is still there to remove again.
    if (source?.kind === 'opencode') {
      const { signOutOfOpenCode } = await import('../cli-agents/opencode.js');
      await signOutOfOpenCode(this.sandbox);
    }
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
      if ((await this.#defaultModel(tx.db, tenantId))?.sourceId === id) {
        await tx.db
          .deleteFrom('settings')
          .where('tenant_id', '=', tenantId)
          .where('key', '=', DEFAULT_MODEL_SETTING)
          .execute();
      }
      // Agents and projects move on to their backups. An agent left with none uses its
      // project's models, and a project left with none the app's default.
      for (const table of ['agents', 'projects'] as const) {
        const rows = await tx.db
          .selectFrom(table)
          .select(['id', 'models'])
          .where('tenant_id', '=', tenantId)
          .execute();
        for (const row of rows) {
          const chain = parseJson(Chain, row.models, `${table}.models`);
          const kept = chain.filter((choice) => choice.sourceId !== id);
          if (kept.length === chain.length) continue;
          await tx.db
            .updateTable(table)
            .set({ models: JSON.stringify(kept) })
            .where('id', '=', row.id)
            .execute();
        }
      }
    });
  }

  async models(tenantId: string, sourceId: string): Promise<AvailableModel[]> {
    const connection = await this.#connection(tenantId, sourceId);
    return this.#offered(connection.kind, connection.baseUrl, connection.apiKey);
  }

  /** For a hire that names no models: the default model, else the first model of the first source. */
  async defaultChain(tenantId: string): Promise<ModelChoice[]> {
    const chosen = await this.#defaultModel(this.db.kysely, tenantId);
    if (chosen) return [chosen];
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

  /** A subscription's models come from its own CLI. */
  async #offered(
    kind: ModelSource['kind'],
    baseUrl: string | null,
    apiKey: string | undefined,
  ): Promise<AvailableModel[]> {
    switch (kind) {
      case 'opencode': {
        const { openCodeModels } = await import('../cli-agents/opencode.js');
        return openCodeModels(this.sandbox);
      }
      case 'claude-code':
      case 'codex':
      case 'antigravity': {
        const { cliModels } = await import('../cli-agents/cli-agents.js');
        return cliModels(kind);
      }
      default:
        return listModels(kind, baseUrl, apiKey);
    }
  }

  async #defaultModel(db: Kysely<Database>, tenantId: string): Promise<ModelChoice | undefined> {
    const row = await db
      .selectFrom('settings')
      .select('value')
      .where('tenant_id', '=', tenantId)
      .where('key', '=', DEFAULT_MODEL_SETTING)
      .executeTakeFirst();
    return row && parseJson(ModelChoice, row.value, 'settings.default-model');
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
