import type { AddModelSource } from '@tippi/protocol';

/** The providers an API key can be for, with what their keys look like. */
export const API_KEY_PROVIDERS = [
  { label: 'Anthropic', value: 'anthropic', placeholder: 'sk-ant-…' },
  { label: 'OpenAI', value: 'openai', placeholder: 'sk-…' },
  { label: 'Google', value: 'google', placeholder: 'AIza…' },
  { label: 'OpenRouter', value: 'openrouter', placeholder: 'sk-or-…' },
  { label: 'OpenAI-compatible', value: 'openai-compatible', placeholder: 'Optional' },
] as const;

export type ApiKeyProvider = (typeof API_KEY_PROVIDERS)[number]['value'];

export interface ApiKeyFields {
  kind: ApiKeyProvider;
  apiKey: string;
  name: string;
  baseUrl: string;
}

/** The request for a key the user typed; only an OpenAI-compatible endpoint needs a name and URL. */
export function apiKeySource(fields: ApiKeyFields, defaultModelId?: string): AddModelSource {
  return fields.kind === 'openai-compatible'
    ? {
        kind: fields.kind,
        name: fields.name,
        baseUrl: fields.baseUrl,
        apiKey: fields.apiKey || undefined,
        defaultModelId,
      }
    : { kind: fields.kind, apiKey: fields.apiKey, defaultModelId };
}
