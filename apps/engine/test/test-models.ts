import type { ModelChoice } from '@dotkin/protocol';
import type { LanguageModel } from 'ai';
import { newId } from '../src/ids.js';
import { MissingSourceError, type ModelTarget } from '../src/models/model-store.js';

/** The model agents hired in tests think with, unless a test names others. */
export const TEST_MODEL: ModelChoice = { sourceId: newId(), modelId: 'claude-haiku-5-5' };

export const defaultModels = async (): Promise<ModelChoice[]> => [TEST_MODEL];

/**
 * Stands in for the model store: every source is an Anthropic key answered by `model`, except
 * the IDs in `removed`, whose sources are gone.
 */
export function mockModels(model: (choice: ModelChoice) => LanguageModel, removed: string[] = []) {
  const target = async (_tenantId: string, choice: ModelChoice): Promise<ModelTarget> => {
    if (removed.includes(choice.sourceId)) throw new MissingSourceError(choice.sourceId);
    return { ...choice, kind: 'anthropic' };
  };
  return {
    target,
    resolve: async (tenantId: string, choice: ModelChoice) => ({
      ...(await target(tenantId, choice)),
      model: model(choice),
    }),
  };
}
