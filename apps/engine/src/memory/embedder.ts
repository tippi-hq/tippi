import type { FeatureExtractionPipeline } from '@huggingface/transformers';
import type { Clock } from '../clock.js';

/** Turns text into vectors for meaning-based search (MEM-3). */
export interface Embedder {
  /** Stored with every vector, so vectors made by another model are rebuilt. */
  readonly model: string;
  /** One unit-length vector per text. Rejects when the model can't be loaded. */
  embed(texts: readonly string[]): Promise<Float32Array[]>;
}

const MODEL = 'Xenova/all-MiniLM-L6-v2';
/** After a failed load (offline first run), wait this long before trying the network again. */
const RETRY_AFTER_MS = 60_000;

export class EmbedderUnavailableError extends Error {
  constructor() {
    super('The embedding model is not available yet');
    this.name = 'EmbedderUnavailableError';
  }
}

/**
 * A small sentence-embedding model run locally with transformers.js (ONNX). It is imported and
 * loaded on first use, never at boot, and downloaded once into `cacheDir`; after that it runs
 * offline.
 */
export function localEmbedder(cacheDir: string, clock: Clock): Embedder {
  let extractor: Promise<FeatureExtractionPipeline> | undefined;
  let failedAt = Number.NEGATIVE_INFINITY;

  const load = (): Promise<FeatureExtractionPipeline> => {
    if (extractor) return extractor;
    if (clock.now() - failedAt < RETRY_AFTER_MS) {
      return Promise.reject(new EmbedderUnavailableError());
    }
    const loading = import('@huggingface/transformers').then(({ env, pipeline }) => {
      // Set globally, not per call: some file lookups ignore the `cache_dir` option and would
      // go to the network even when the model is cached, which breaks offline use.
      env.cacheDir = cacheDir;
      return pipeline('feature-extraction', MODEL, { dtype: 'q8' });
    });
    extractor = loading;
    // Forget the failure so a later call retries; callers still receive the rejection.
    loading.catch(() => {
      extractor = undefined;
      failedAt = clock.now();
    });
    return loading;
  };

  return {
    model: `${MODEL}:q8`,
    async embed(texts) {
      const extract = await load();
      const output = await extract([...texts], { pooling: 'mean', normalize: true });
      const [count = 0, size = 0] = output.dims;
      const data = output.data;
      if (!(data instanceof Float32Array)) throw new Error('Unexpected embedding type');
      return Array.from({ length: count }, (_, row) => data.slice(row * size, (row + 1) * size));
    },
  };
}
