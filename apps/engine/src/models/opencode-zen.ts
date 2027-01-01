import { type AvailableModel, OPENCODE_ZEN_URL } from '@tippi/protocol';
import type { LanguageModel } from 'ai';
import { z } from 'zod';
import { getJson } from './get-json.js';

/** The API formats tippi speaks, in the order it prefers them for a model that answers in several. */
const FORMATS = ['chat-completions', 'responses', 'messages', 'generate-content'] as const;
type Format = (typeof FORMATS)[number];

/** Where each format answers. The model list says so too, but it mustn't decide where a key goes. */
const BASE_URLS: Record<Format, string> = {
  'chat-completions': 'https://opencode.ai/inference/openai/v1',
  responses: 'https://opencode.ai/inference/openai/v1',
  messages: 'https://opencode.ai/inference/anthropic/v1',
  'generate-content': 'https://opencode.ai/inference/google/v1beta',
};

const ZenModels = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      type: z.string(),
      api: z.record(z.string(), z.unknown()),
      limit: z.object({ output: z.number().optional() }),
    }),
  ),
});

/** How to call each model last listed, so a reply doesn't wait for the list. */
let calls = new Map<string, { format: Format; maxOutputTokens: number | undefined }>();

export const isZen = (baseUrl: string | null) => baseUrl?.replace(/\/+$/, '') === OPENCODE_ZEN_URL;

/** Zen's chat models: it also lists ones for images, speech and embeddings. */
export async function zenModels(
  apiKey: string | undefined,
  timeoutMs = 10_000,
): Promise<AvailableModel[]> {
  const headers: Record<string, string> = apiKey ? { authorization: `Bearer ${apiKey}` } : {};
  const { data } = ZenModels.parse(await getJson(`${OPENCODE_ZEN_URL}/models`, headers, timeoutMs));
  const models: AvailableModel[] = [];
  const found: typeof calls = new Map();
  for (const { id, name, type, api, limit } of data) {
    const format = FORMATS.find((each) => each in api);
    if (type !== 'chat' || !format) continue;
    found.set(id, { format, maxOutputTokens: limit.output });
    models.push({ id, name });
  }
  calls = found;
  return models.sort((a, b) => a.name.localeCompare(b.name));
}

/** A Zen model, called in the format its maker's API has: Zen translates between none of them. */
export async function zenModel(
  apiKey: string | undefined,
  modelId: string,
): Promise<LanguageModel> {
  if (!calls.has(modelId)) await zenModels(apiKey);
  const call = calls.get(modelId);
  if (!call) throw new Error(`OpenCode Zen has no chat model ${modelId}`);
  const settings = { baseURL: BASE_URLS[call.format], apiKey: apiKey ?? '' };
  switch (call.format) {
    case 'chat-completions': {
      const { createOpenAICompatible } = await import('@ai-sdk/openai-compatible');
      return createOpenAICompatible({ name: 'opencode', ...settings })(modelId);
    }
    case 'responses': {
      const { createOpenAI } = await import('@ai-sdk/openai');
      return createOpenAI(settings).responses(modelId);
    }
    case 'messages': {
      const { createAnthropic } = await import('@ai-sdk/anthropic');
      const { defaultSettingsMiddleware, wrapLanguageModel } = await import('ai');
      // Without a limit, the provider cuts a model it doesn't know, such as Qwen's, at 4096 tokens.
      const { maxOutputTokens } = call;
      return wrapLanguageModel({
        model: createAnthropic(settings)(modelId),
        middleware: defaultSettingsMiddleware({ settings: { maxOutputTokens } }),
      });
    }
    case 'generate-content': {
      const { createGoogleGenerativeAI } = await import('@ai-sdk/google');
      return createGoogleGenerativeAI(settings)(modelId);
    }
  }
}
