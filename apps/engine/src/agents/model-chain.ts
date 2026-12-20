import { type Agent, ModelChain, type ModelChoice } from '@tippi/protocol';
import type { Db } from '../db/database.js';
import { parseJson } from '../db/json.js';
import type { ModelStore } from '../models/model-store.js';

export interface ModelChainDeps {
  db: Db;
  models: Pick<ModelStore, 'defaultChain'>;
}

/**
 * The models an agent works with in a project: its own chain; if it names none, the project's;
 * if that is empty too, the app's default.
 */
export async function modelChain(
  deps: ModelChainDeps,
  tenantId: string,
  agent: Agent,
  projectId: string | null,
): Promise<ModelChoice[]> {
  if (agent.models.length > 0) return agent.models;
  if (projectId) {
    const row = await deps.db.kysely
      .selectFrom('projects')
      .select('models')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', projectId)
      .executeTakeFirst();
    const project = row ? parseJson(ModelChain, row.models, 'projects.models') : [];
    if (project.length > 0) return project;
  }
  return deps.models.defaultChain(tenantId);
}
