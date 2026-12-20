import type { ModelChoice } from '@tippi/protocol';
import type { LanguageModel } from 'ai';
import { newId } from '../src/ids.js';
import { MissingSourceError, type ModelTarget } from '../src/models/model-store.js';

/** The model agents hired in tests think with, unless a test names others. */
export const TEST_MODEL: ModelChoice = { sourceId: newId(), modelId: 'claude-haiku-5-5' };

export const defaultModels = async (): Promise<ModelChoice[]> => [TEST_MODEL];

/**
 * Stands in for the model store: every source is an Anthropic key answered by `model`, except
 * the IDs in `removed`, whose sources are gone, and in `claudeCode`, the user's Claude Code.
 */
export function mockModels(
  model: (choice: ModelChoice) => LanguageModel,
  removed: string[] = [],
  claudeCode: string[] = [],
) {
  const target = async (_tenantId: string, choice: ModelChoice): Promise<ModelTarget> => {
    if (removed.includes(choice.sourceId)) throw new MissingSourceError(choice.sourceId);
    return { ...choice, kind: claudeCode.includes(choice.sourceId) ? 'claude-code' : 'anthropic' };
  };
  return {
    target,
    defaultChain: defaultModels,
    resolve: async (tenantId: string, choice: ModelChoice) => ({
      ...(await target(tenantId, choice)),
      model: model(choice),
    }),
  };
}
