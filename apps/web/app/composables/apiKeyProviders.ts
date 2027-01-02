import {
  type AddModelSource,
  type AvailableModel,
  type ModelSource,
  OPENCODE_ZEN_URL,
} from '@tippi/protocol';

/** The providers an API key can be for, with what their keys look like. */
export const API_KEY_PROVIDERS = [
  { label: 'Anthropic', value: 'anthropic', placeholder: 'sk-ant-…' },
  { label: 'OpenAI', value: 'openai', placeholder: 'sk-…' },
  { label: 'Google', value: 'google', placeholder: 'AIza…' },
  { label: 'OpenRouter', value: 'openrouter', placeholder: 'sk-or-…' },
  { label: 'OpenCode Zen', value: 'opencode', placeholder: 'sk-…' },
  { label: 'Kimi', value: 'kimi', placeholder: 'sk-…' },
  { label: 'DeepSeek', value: 'deepseek', placeholder: 'sk-…' },
  { label: 'OpenAI-compatible', value: 'openai-compatible', placeholder: 'Optional' },
] as const;

/** OpenAI-compatible providers tippi knows: where they answer, and where the user gets a key. */
export const KNOWN_ENDPOINTS = {
  opencode: {
    name: 'OpenCode Zen',
    baseUrl: OPENCODE_ZEN_URL,
    keyPage: 'https://opencode.ai/auth',
  },
  kimi: {
    name: 'Kimi',
    baseUrl: 'https://api.moonshot.ai/v1',
    keyPage: 'https://platform.kimi.ai/console/api-keys',
  },
  deepseek: {
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com',
    keyPage: 'https://platform.deepseek.com/api_keys',
  },
} as const;
export type KnownEndpoint = keyof typeof KNOWN_ENDPOINTS;

/**
 * The model new agents start with, where the first one listed won't do: OpenRouter lists every
 * maker's models, image and speech ones included, and OpenCode Zen's first may be one of the dearest.
 */
const STARTING_MODELS: Record<string, string> = {
  'https://openrouter.ai/api/v1': 'openrouter/auto',
  [KNOWN_ENDPOINTS.opencode.baseUrl]: 'deepseek-v4.1-flash',
};

/** The model a source's new agents start with, or nothing when it offers none. */
export function startingModel(
  source: Pick<ModelSource, 'baseUrl'> | AddModelSource,
  models: readonly AvailableModel[],
): AvailableModel | undefined {
  const preferred = STARTING_MODELS[('baseUrl' in source && source.baseUrl) || ''];
  return models.find((model) => model.id === preferred) ?? models[0];
}

export type ApiKeyProvider = (typeof API_KEY_PROVIDERS)[number]['value'];

export interface ApiKeyFields {
  kind: ApiKeyProvider;
  apiKey: string;
  name: string;
  baseUrl: string;
}

/** The request for a key the user typed; only an endpoint tippi doesn't know needs a name and URL. */
export function apiKeySource(fields: ApiKeyFields, defaultModelId?: string): AddModelSource {
  switch (fields.kind) {
    case 'openai-compatible':
      return {
        kind: fields.kind,
        name: fields.name,
        baseUrl: fields.baseUrl,
        apiKey: fields.apiKey || undefined,
        defaultModelId,
      };
    case 'opencode':
    case 'kimi':
    case 'deepseek': {
      const { name, baseUrl } = KNOWN_ENDPOINTS[fields.kind];
      // OpenCode Zen lists its models without a key, so the engine's check would pass.
      if (!fields.apiKey.trim()) throw new Error(`Paste your ${name} key first`);
      return { kind: 'openai-compatible', name, baseUrl, apiKey: fields.apiKey, defaultModelId };
    }
    default:
      return { kind: fields.kind, apiKey: fields.apiKey, defaultModelId };
  }
}
