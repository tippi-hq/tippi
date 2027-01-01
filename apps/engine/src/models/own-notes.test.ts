import { simulateReadableStream, streamText, wrapLanguageModel } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { expect, it } from 'vitest';
import { ownNotes } from './own-notes.js';

const note = { anthropic: { signature: 'signed' } };
const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};

it('keeps the notes of a streamed reply for the model that made them', async () => {
  const model = new MockLanguageModelV4({
    doStream: async () => ({
      stream: simulateReadableStream({
        chunks: [
          { type: 'reasoning-start', id: 'r' },
          { type: 'reasoning-delta', id: 'r', delta: 'Hm.' },
          { type: 'reasoning-end', id: 'r', providerMetadata: note },
          { type: 'finish', finishReason: { unified: 'stop', raw: undefined }, usage },
        ],
      }),
    }),
  });
  const owned = (owner: string) => wrapLanguageModel({ model, middleware: ownNotes(owner) });
  const messages = await streamText({ model: owned('a'), prompt: 'hi' }).responseMessages;
  expect(JSON.stringify(messages)).toContain('"a:anthropic":{"signature":"signed"}');

  const noted = async (owner: string) => {
    await streamText({
      model: owned(owner),
      messages: [...messages, { role: 'user', content: 'And now?' }],
    }).text;
    return JSON.stringify(model.doStreamCalls.at(-1)?.prompt);
  };
  expect(await noted('a')).toContain('"anthropic":{"signature":"signed"}');
  expect(await noted('b')).not.toContain('signed');
});
