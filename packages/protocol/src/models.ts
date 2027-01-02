import { z } from 'zod';
import { Id, Timestamp } from './ids.js';

export const ApiKeySourceKind = z.enum([
  'anthropic',
  'openai',
  'google',
  'openrouter',
  'openai-compatible',
]);
export const LocalSourceKind = z.enum(['ollama', 'lmstudio', 'llamacpp']);
export const SubscriptionSourceKind = z.enum(['claude-code', 'codex', 'antigravity', 'opencode']);
export type SubscriptionSourceKind = z.infer<typeof SubscriptionSourceKind>;
export const ModelSourceKind = z.union([ApiKeySourceKind, LocalSourceKind, SubscriptionSourceKind]);
export type ModelSourceKind = z.infer<typeof ModelSourceKind>;

/** Display names for each kind of source. */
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
  opencode: 'OpenCode',
};

/** OpenCode Zen's address: a key for it is saved as an OpenAI-compatible source (MOD-1). */
export const OPENCODE_ZEN_URL = 'https://opencode.ai/zen/v1';

export const ModelSource = z.object({
  id: Id,
  kind: ModelSourceKind,
  name: z.string(),
  baseUrl: z.string().nullable(),
  hasSecret: z.boolean(),
  createdAt: Timestamp,
});
export type ModelSource = z.infer<typeof ModelSource>;

const ModelId = z.string().min(1).max(200);

/** `defaultModelId` names the model new agents start with (MOD-1). */
export const AddModelSource = z.discriminatedUnion('kind', [
  z.object({
    kind: ApiKeySourceKind.exclude(['openai-compatible']),
    apiKey: z.string().min(8).max(500),
    defaultModelId: ModelId.optional(),
  }),
  z.object({
    kind: z.literal('openai-compatible'),
    name: z.string().min(1).max(80),
    baseUrl: z.url(),
    apiKey: z.string().max(500).optional(),
    defaultModelId: ModelId.optional(),
  }),
  z.object({ kind: LocalSourceKind, baseUrl: z.url().optional() }),
  z.object({ kind: SubscriptionSourceKind }),
]);
export type AddModelSource = z.infer<typeof AddModelSource>;

/** One model an agent can think with: a source the user set up, and a model it offers. */
export const ModelChoice = z.object({ sourceId: Id, modelId: ModelId });
export type ModelChoice = z.infer<typeof ModelChoice>;

/**
 * Models in order: the primary first, then up to two backups, tried in turn (AGT-3). An agent's
 * empty chain uses its project's; a project's empty chain uses the app's default.
 */
export const ModelChain = z.array(ModelChoice).max(3);

export const AvailableModel = z.object({
  id: z.string(),
  name: z.string(),
  /** Which of the source's services has it, where the source is several: OpenCode's Go or Zen. */
  service: z.string().optional(),
  /** Its maker may train on what it is sent. */
  trainsOnPrompts: z.boolean().optional(),
});
export type AvailableModel = z.infer<typeof AvailableModel>;

/** Something on this Mac the user could use without typing anything (MOD-2, MOD-3). */
export const DetectedSource = z.object({
  kind: z.union([LocalSourceKind, SubscriptionSourceKind]),
  baseUrl: z.string().nullable(),
  models: z.array(AvailableModel),
  /**
   * Usable now: a subscription is signed in, a local server is running. An answer a phone kept from
   * before this field was there has only such sources.
   */
  ready: z.boolean().default(true),
});
export type DetectedSource = z.infer<typeof DetectedSource>;

/**
 * The Codex CLI that Codex subscriptions run on. tippi uses the user's own `codex` when it is
 * new enough, and otherwise installs it on first use instead of shipping it in the app.
 */
export const CodexStatus = z.discriminatedUnion('state', [
  z.object({ state: z.literal('ready') }),
  z.object({ state: z.literal('missing') }),
  z.object({
    state: z.literal('downloading'),
    /** Always 0, and the total null: OpenAI's installer doesn't say. Kept for apps that read them. */
    receivedBytes: z.number().int().nonnegative(),
    totalBytes: z.number().int().positive().nullable(),
  }),
  z.object({ state: z.literal('failed'), error: z.string() }),
]);
export type CodexStatus = z.infer<typeof CodexStatus>;

/** What the user can sign in to from tippi: a subscription, through its own CLI, or OpenRouter. */
export const SignInKind = z.union([SubscriptionSourceKind, z.literal('openrouter')]);
export type SignInKind = z.infer<typeof SignInKind>;

export const StartSignIn = z.object({ kind: SignInKind });
export type StartSignIn = z.infer<typeof StartSignIn>;

/** Where a sign-in stands. A subscription's CLI is installed first if this Mac lacks it (MOD-2). */
export const SignInStatus = z.discriminatedUnion('state', [
  z.object({ state: z.literal('idle') }),
  z.object({ state: z.literal('starting') }),
  /** `progress` is from 0 to 1, or null while the engine can't tell. */
  z.object({ state: z.literal('installing'), progress: z.number().min(0).max(1).nullable() }),
  /** Waiting for the user in the browser. `url` is the page, once known. */
  z.object({ state: z.literal('signing-in'), url: z.url({ protocol: /^https$/ }).nullable() }),
  z.object({ state: z.literal('ready'), sourceId: Id }),
  z.object({ state: z.literal('failed'), error: z.string() }),
]);
export type SignInStatus = z.infer<typeof SignInStatus>;
