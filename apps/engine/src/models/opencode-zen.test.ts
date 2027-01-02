import { OPENCODE_ZEN_URL } from '@tippi/protocol';
import { generateText, type LanguageModel } from 'ai';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EscalationError } from '../tasks/stage-context.js';
import { listModels } from './discovery.js';
import { SourceAuthError } from './get-json.js';
import { languageModel } from './providers.js';

const model = (id: string, name: string, type: string, ...formats: string[]) => ({
  id,
  name,
  type,
  // An address in the list must never be where the key goes.
  api: Object.fromEntries(formats.map((each) => [each, { base_url: 'https://elsewhere.test' }])),
  limit: { context: 200_000, output: 64_000 },
});
const cost = (price: number) => ({ text: { input: { price }, output: { price } } });
const LISTED = [
  { ...model('pickle', 'Pickle', 'chat', 'chat-completions'), cost: cost(0.1) },
  model('deepseek-v4.1-flash', 'Seek', 'chat', 'chat-completions'),
  model('gpt', 'GPT', 'chat', 'responses'),
  model('claude', 'Claude', 'chat', 'messages'),
  model('gemini', 'Gemini', 'chat', 'generate-content', 'interactions'),
  model('painter', 'Painter', 'image', 'images', 'generate-content'),
  model('someday', 'Someday', 'chat', 'a-format-of-the-future'),
  { ...model('gratis', 'Gratis', 'chat', 'chat-completions'), cost: cost(0) },
  { id: 'unfinished', type: 'chat' },
];

/** What each of a maker's own API answers, by the end of the address it is called at. */
const ANSWERS: Record<string, unknown> = {
  '/inference/openai/v1/chat/completions': {
    id: 'a',
    created: 0,
    model: 'pickle',
    choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
  },
  '/inference/openai/v1/responses': {
    id: 'a',
    created_at: 0,
    model: 'gpt',
    output: [
      { type: 'reasoning', id: 'rs_zen', summary: [], encrypted_content: 'sealed-by-zen' },
      {
        type: 'message',
        role: 'assistant',
        id: 'm',
        content: [{ type: 'output_text', text: 'hi', annotations: [] }],
      },
    ],
    usage: { input_tokens: 1, output_tokens: 1 },
  },
  '/inference/anthropic/v1/messages': {
    type: 'message',
    id: 'a',
    model: 'claude',
    role: 'assistant',
    content: [{ type: 'text', text: 'hi' }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 1, output_tokens: 1 },
  },
  '/inference/google/v1beta/models/gemini:generateContent': {
    candidates: [{ content: { role: 'model', parts: [{ text: 'hi' }] }, finishReason: 'STOP' }],
  },
};

let asked: { url: URL; headers: Headers; body: string }[] = [];
let listed = LISTED;
let down = false;

beforeEach(() => {
  asked = [];
  listed = LISTED;
  down = false;
  vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input);
    asked.push({ url, headers: new Headers(init?.headers), body: String(init?.body) });
    if (new Headers(init?.headers).get('authorization') === 'Bearer wrong') {
      return new Response('{}', { status: 401 });
    }
    if (down) return new Response('{}', { status: 503, headers: { 'retry-after': '7' } });
    if (url.pathname === '/zen/v1/models') return Response.json({ data: listed });
    const answer = ANSWERS[url.pathname];
    return answer ? Response.json(answer) : new Response('{}', { status: 404 });
  });
});
afterEach(() => vi.unstubAllGlobals());

const zen = (modelId: string, baseUrl: string = OPENCODE_ZEN_URL) =>
  languageModel(
    { kind: 'openai-compatible', name: 'OpenCode', baseUrl, apiKey: 'sk-zen' },
    modelId,
  );
const ask = async (modelId: string, baseUrl?: string) =>
  generateText({ model: await zen(modelId, baseUrl), prompt: 'hi', maxRetries: 0 });

it('offers the chat models a key can call, by their names, after the one agents start on', async () => {
  const models = await listModels('openai-compatible', OPENCODE_ZEN_URL, 'sk-zen');
  expect(models).toEqual([
    { id: 'deepseek-v4.1-flash', name: 'Seek' },
    { id: 'claude', name: 'Claude' },
    { id: 'gemini', name: 'Gemini' },
    { id: 'gpt', name: 'GPT' },
    { id: 'pickle', name: 'Pickle' },
  ]);
});

it('refuses a key that OpenCode refuses, and none at all, which it would take', async () => {
  for (const key of ['wrong', '', undefined]) {
    const listing = listModels('openai-compatible', OPENCODE_ZEN_URL, key);
    await expect(listing).rejects.toThrow(SourceAuthError);
  }
});

it.each([
  ['pickle', '/inference/openai/v1/chat/completions'],
  ['gpt', '/inference/openai/v1/responses'],
  ['claude', '/inference/anthropic/v1/messages'],
  ['gemini', '/inference/google/v1beta/models/gemini:generateContent'],
])('calls %s in the format it answers in, at OpenCode only', async (modelId, path) => {
  expect((await ask(modelId)).text).toBe('hi');
  const call = asked.at(-1);
  expect(call?.url.pathname).toBe(path);
  expect([...(call?.headers.values() ?? [])].some((value) => value.endsWith('sk-zen'))).toBe(true);
  expect(new Set(asked.map(({ url }) => url.origin))).toEqual(new Set(['https://opencode.ai']));
});

it('lets a model it calls as Claude write as much as OpenCode says it can', async () => {
  await ask('claude');
  expect(JSON.parse(asked.at(-1)?.body ?? '')).toMatchObject({ max_tokens: 64_000 });
});

it('works for a key saved with a slash at the end of its address', async () => {
  expect((await ask('claude', `${OPENCODE_ZEN_URL}/`)).text).toBe('hi');
});

it('tells the user that a free model takes no key, rather than wait for it', async () => {
  await expect(ask('gratis')).rejects.toThrow(EscalationError);
  expect(asked.every(({ url }) => url.pathname === '/zen/v1/models')).toBe(true);
});

it('looks again for a model that came after the last list, and says when there is none', async () => {
  await listModels('openai-compatible', OPENCODE_ZEN_URL, 'sk-zen');
  await expect(ask('newcomer')).rejects.toThrow('can’t use newcomer');
  listed = [...LISTED, model('newcomer', 'Newcomer', 'chat', 'chat-completions')];
  expect((await ask('newcomer')).text).toBe('hi');
});

it('fails as a model’s own call does while the list is down, so the task is tried again', async () => {
  down = true;
  await expect(ask('not-listed-yet')).rejects.toMatchObject({
    isRetryable: true,
    responseHeaders: { 'retry-after': '7' },
  });
});

it('gives what a model noted in its reply back to that model only', async () => {
  const { responseMessages } = await ask('gpt');
  const next = async (model: LanguageModel) => {
    const messages = [...responseMessages, { role: 'user' as const, content: 'And now?' }];
    await generateText({ model, messages, maxRetries: 0 }).catch(() => undefined);
    return asked.at(-1)?.body;
  };
  expect(await next(await zen('gpt'))).toContain('sealed-by-zen');
  // The user's own key can't read it, and OpenAI refuses what it can't read.
  const own = { kind: 'openai' as const, name: 'OpenAI', baseUrl: null, apiKey: 'sk-own' };
  const sent = await next(await languageModel(own, 'gpt'));
  expect(asked.at(-1)?.url.host).toBe('api.openai.com');
  expect(sent).toContain('And now?');
  expect(sent).not.toMatch(/sealed-by-zen|rs_zen|item_reference/);
});
