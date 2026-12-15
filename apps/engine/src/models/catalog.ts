import type { AvailableModel, ModelSourceKind } from '@dotkin/protocol';

/** Price per million tokens, in micro-USD. */
export interface Price {
  input: number;
  output: number;
}

const usd = (dollars: number) => Math.round(dollars * 1_000_000);

/** Claude models we know up front, with first-party API prices (for estimates, MOD-4). */
export const ANTHROPIC_MODELS: ReadonlyArray<AvailableModel & { price: Price }> = [
  { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', price: { input: usd(4), output: usd(20) } },
  { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', price: { input: usd(2), output: usd(10) } },
  {
    id: 'claude-haiku-5-5',
    name: 'Claude Haiku 5.5',
    price: { input: usd(0.1), output: usd(0.5) },
  },
  { id: 'claude-fable-5-2', name: 'Claude Fable 5.2', price: { input: usd(8), output: usd(40) } },
];

/** Where each kind of source lives when the user doesn't say. */
export const DEFAULT_BASE_URLS: Partial<Record<ModelSourceKind, string>> = {
  openrouter: 'https://openrouter.ai/api/v1',
  ollama: 'http://127.0.0.1:11434',
  lmstudio: 'http://127.0.0.1:1234/v1',
  llamacpp: 'http://127.0.0.1:8080/v1',
};

export const SOURCE_NAMES: Record<ModelSourceKind, string> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  google: 'Google',
  openrouter: 'OpenRouter',
  'openai-compatible': 'OpenAI-compatible',
  ollama: 'Ollama',
  lmstudio: 'LM Studio',
  llamacpp: 'llama.cpp',
  'claude-code': 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
};

/** Aliases set up automatically when the first source is added, so hiring needs no model choice. */
export function defaultAliases(
  kind: ModelSourceKind,
  models: readonly AvailableModel[],
): { smart: string; fast: string } | undefined {
  if (kind === 'anthropic') return { smart: 'claude-opus-5-5', fast: 'claude-haiku-5-5' };
  const first = models[0]?.id;
  return first ? { smart: first, fast: first } : undefined;
}

/** Estimated cost in micro-USD; zero when the price is unknown or the model is local. */
export function estimateCost(
  kind: ModelSourceKind,
  modelId: string,
  inputTokens: number,
  outputTokens: number,
): number {
  if (kind !== 'anthropic') return 0;
  const price = ANTHROPIC_MODELS.find((model) => model.id === modelId)?.price;
  if (!price) return 0;
  return Math.round((inputTokens * price.input + outputTokens * price.output) / 1_000_000);
}
