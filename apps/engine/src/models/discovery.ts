import type { AvailableModel, DetectedSource, ModelSourceKind } from '@tippi/protocol';
import { z } from 'zod';
import { ANTHROPIC_MODELS, DEFAULT_BASE_URLS } from './catalog.js';

const OpenAiModels = z.object({ data: z.array(z.object({ id: z.string() })) });
const OllamaTags = z.object({ models: z.array(z.object({ name: z.string() })) });
const GoogleModels = z.object({
  models: z.array(
    z.object({
      name: z.string(),
      displayName: z.string().optional(),
      supportedGenerationMethods: z.array(z.string()).optional(),
    }),
  ),
});

export class SourceAuthError extends Error {
  constructor(source: string) {
    super(`${source} rejected the key`);
    this.name = 'SourceAuthError';
  }
}

async function getJson(url: string, headers: Record<string, string>, timeoutMs: number) {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
  if (response.status === 401 || response.status === 403) throw new SourceAuthError(url);
  if (!response.ok) throw new Error(`Listing models failed with HTTP ${response.status}`);
  return response.json();
}

/**
 * The models a source offers. Doubles as a key check: providers that list models only for
 * valid keys reject a bad one here, before it is saved.
 */
export async function listModels(
  kind: ModelSourceKind,
  baseUrl: string | null,
  apiKey: string | undefined,
  timeoutMs = 10_000,
): Promise<AvailableModel[]> {
  const base = baseUrl ?? DEFAULT_BASE_URLS[kind] ?? '';
  const bearer: Record<string, string> = apiKey ? { authorization: `Bearer ${apiKey}` } : {};
  switch (kind) {
    case 'anthropic': {
      await getJson(
        'https://api.anthropic.com/v1/models?limit=1',
        { 'x-api-key': apiKey ?? '', 'anthropic-version': '2023-06-01' },
        timeoutMs,
      );
      return ANTHROPIC_MODELS.map(({ id, name }) => ({ id, name }));
    }
    case 'google': {
      const body = GoogleModels.parse(
        await getJson(
          'https://generativelanguage.googleapis.com/v1beta/models?pageSize=200',
          { 'x-goog-api-key': apiKey ?? '' },
          timeoutMs,
        ),
      );
      return body.models
        .filter((model) => model.supportedGenerationMethods?.includes('generateContent') ?? true)
        .map((model) => {
          const id = model.name.replace(/^models\//, '');
          return { id, name: model.displayName ?? id };
        });
    }
    case 'ollama': {
      const body = OllamaTags.parse(await getJson(`${base}/api/tags`, {}, timeoutMs));
      return body.models.map((model) => ({ id: model.name, name: model.name }));
    }
    case 'openai':
    case 'openrouter':
    case 'openai-compatible':
    case 'lmstudio':
    case 'llamacpp': {
      const url = kind === 'openai' ? 'https://api.openai.com/v1/models' : `${base}/models`;
      const body = OpenAiModels.parse(await getJson(url, bearer, timeoutMs));
      return body.data
        .map((model) => ({ id: model.id, name: model.id }))
        .sort((a, b) => a.id.localeCompare(b.id));
    }
    case 'claude-code':
    case 'codex':
    case 'antigravity': {
      const { cliModels } = await import('../cli-agents/cli-agents.js');
      return cliModels(kind);
    }
  }
}

/** Local model servers running on this Mac right now (MOD-3). Quick probes; silence means absent. */
export async function detectLocalSources(): Promise<DetectedSource[]> {
  const kinds = ['ollama', 'lmstudio', 'llamacpp'] as const;
  const found = await Promise.all(
    kinds.map(async (kind) => {
      try {
        const models = await listModels(kind, null, undefined, 400);
        return { kind, baseUrl: DEFAULT_BASE_URLS[kind] ?? null, models, ready: true };
      } catch {
        // Not running: connection refused or timeout. Expected, not an error.
        return undefined;
      }
    }),
  );
  return found.filter((source) => source !== undefined);
}
