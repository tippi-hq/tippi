import type { Embedder } from '../src/memory/embedder.js';

/** Words that mean the same thing to the fake model. Each group is one vector dimension. */
const CONCEPTS = [
  ['morning', 'early', 'dawn', 'mornings'],
  ['meeting', 'meetings', 'call', 'calls'],
  ['revenue', 'sales', 'income'],
  ['dog', 'puppy', 'pet'],
  ['coffee', 'espresso', 'latte'],
];

/**
 * A deterministic stand-in for the embedding model: texts that share a concept are close,
 * even with no word in common. Set `available` to false to simulate an offline first run.
 */
export function fakeEmbedder(model = 'fake-concepts') {
  const state = { available: true, calls: 0 };
  const embedder: Embedder = {
    model,
    async embed(texts) {
      state.calls++;
      if (!state.available) throw new Error('offline');
      return texts.map((text) => {
        const words = new Set(text.toLowerCase().match(/[a-z]+/g));
        // A small constant component keeps every vector non-zero.
        const raw = [0.1, ...CONCEPTS.map((group) => (group.some((w) => words.has(w)) ? 1 : 0))];
        const length = Math.hypot(...raw);
        return Float32Array.from(raw, (value) => value / length);
      });
    },
  };
  return { embedder, state };
}
