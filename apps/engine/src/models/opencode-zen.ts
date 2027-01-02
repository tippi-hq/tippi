import { type AvailableModel, OPENCODE_ZEN_URL } from '@tippi/protocol';
import type { LanguageModel } from 'ai';
import { z } from 'zod';
import { EscalationError } from '../tasks/stage-context.js';
import { getJson, SourceAuthError } from './get-json.js';
import { ownNotes } from './own-notes.js';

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

const Price = z.object({ price: z.number() });
/** Listed first, as new agents start on the first: one of the cheapest. */
const STARTING_MODEL = 'deepseek-v4.1-flash';

const ZenModels = z.object({ data: z.array(z.unknown()) });
const ZenModel = z.object({
  id: z.string(),
  name: z.string(),
  type: z.literal('chat'),
  api: z.record(z.string(), z.unknown()),
  limit: z.object({ output: z.number().optional() }),
  cost: z.object({ text: z.object({ input: Price, output: Price }) }).optional(),
});

/** How to call each model last listed, so a reply doesn't wait for the list. */
let calls = new Map<string, { format: Format; maxOutputTokens: number | undefined }>();

export const isZen = (baseUrl: string | null) => baseUrl?.replace(/\/+$/, '') === OPENCODE_ZEN_URL;

/**
 * Zen's chat models: it also lists ones for images, speech and embeddings. Its free ones answer only
 * inside OpenCode, and refuse every call made with a key.
 */
export async function zenModels(
  apiKey: string | undefined,
  timeoutMs = 10_000,
): Promise<AvailableModel[]> {
  // It lists them without a key too, but answers none.
  if (!apiKey) throw new SourceAuthError('OpenCode Zen');
  const headers = { authorization: `Bearer ${apiKey}` };
  const { data } = ZenModels.parse(await getJson(`${OPENCODE_ZEN_URL}/models`, headers, timeoutMs));
  const models: AvailableModel[] = [];
  const found: typeof calls = new Map();
  for (const entry of data) {
    // One of another type, or one we can't read, mustn't hide the rest.
    const model = ZenModel.safeParse(entry);
    if (!model.success) continue;
    const { id, name, api, limit, cost } = model.data;
    const format = FORMATS.find((each) => each in api);
    const free = cost?.text.input.price === 0 && cost.text.output.price === 0;
    if (!format || free) continue;
    found.set(id, { format, maxOutputTokens: limit.output });
    models.push({ id, name });
  }
  calls = found;
  const rank = ({ id }: AvailableModel) => Number(id !== STARTING_MODEL);
  return models.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}

/** A Zen model, called in the format its maker's API has: Zen translates between none of them. */
export async function zenModel(
  apiKey: string | undefined,
  modelId: string,
): Promise<LanguageModel> {
  if (!calls.has(modelId)) await zenModels(apiKey);
  const call = calls.get(modelId);
  if (!call) {
    throw new EscalationError(
      `An OpenCode Zen key can’t use ${modelId}. Pick another model for this agent.`,
      { failure: true },
    );
  }
  const { defaultSettingsMiddleware, wrapLanguageModel } = await import('ai');
  // Without a limit, Anthropic's provider cuts a model it doesn't know, such as Qwen's, at 4096
  // tokens. And OpenAI's would count on Zen's account keeping each reply, rather than send it again.
  const settings = {
    ...(call.format === 'messages' ? { maxOutputTokens: call.maxOutputTokens } : {}),
    ...(call.format === 'responses' ? { providerOptions: { openai: { store: false } } } : {}),
  };
  return wrapLanguageModel({
    model: await callable(call.format, apiKey ?? '', modelId),
    middleware: [defaultSettingsMiddleware({ settings }), ownNotes(`zen/${modelId}`)],
  });
}

async function callable(format: Format, apiKey: string, modelId: string) {
  const settings = { baseURL: BASE_URLS[format], apiKey };
  switch (format) {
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
      return createAnthropic(settings)(modelId);
    }
    case 'generate-content': {
      const { createGoogleGenerativeAI } = await import('@ai-sdk/google');
      return createGoogleGenerativeAI(settings)(modelId);
    }
  }
}
