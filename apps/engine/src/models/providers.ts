import type { ModelSourceKind } from '@tippi/protocol';
import type { LanguageModel } from 'ai';
import { DEFAULT_BASE_URLS } from './catalog.js';
import { isZen, zenModel } from './opencode-zen.js';

export interface SourceConnection {
  kind: ModelSourceKind;
  name: string;
  baseUrl: string | null;
  apiKey: string | undefined;
}

/** Build an AI SDK model for a source. Provider packages load lazily to keep engine start fast. */
export async function languageModel(
  source: SourceConnection,
  modelId: string,
): Promise<LanguageModel> {
  const base = source.baseUrl ?? DEFAULT_BASE_URLS[source.kind];
  switch (source.kind) {
    case 'anthropic': {
      const { createAnthropic } = await import('@ai-sdk/anthropic');
      return createAnthropic({ apiKey: source.apiKey })(modelId);
    }
    case 'openai': {
      const { createOpenAI } = await import('@ai-sdk/openai');
      return createOpenAI({ apiKey: source.apiKey })(modelId);
    }
    case 'google': {
      const { createGoogleGenerativeAI } = await import('@ai-sdk/google');
      return createGoogleGenerativeAI({ apiKey: source.apiKey })(modelId);
    }
    case 'ollama':
    case 'openrouter':
    case 'openai-compatible':
    case 'lmstudio':
    case 'llamacpp': {
      if (isZen(source.baseUrl)) return zenModel(source.apiKey, modelId);
      const { createOpenAICompatible } = await import('@ai-sdk/openai-compatible');
      const baseURL = source.kind === 'ollama' ? `${base}/v1` : (base ?? '');
      return createOpenAICompatible({
        name: source.kind,
        baseURL,
        ...(source.apiKey ? { apiKey: source.apiKey } : {}),
      })(modelId);
    }
    case 'claude-code':
    case 'codex':
    case 'antigravity':
    case 'opencode':
      throw new Error(`${source.name} is not available as a model yet`);
  }
}
