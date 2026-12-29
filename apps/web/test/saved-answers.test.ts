import { beforeEach, describe, expect, it, vi } from 'vitest';

const pages = new Map<string, unknown>();
const pageStoreOf = {
  get: (key: string) => pages.get(key),
  put: (value: unknown, key: string) => void pages.set(key, value),
  delete: (key: string) => void pages.delete(key),
  getAllKeys: () => [...pages.keys()],
};
vi.stubGlobal(
  'pageStore',
  () => async (_: string, run: (store: typeof pageStoreOf) => unknown) => run(pageStoreOf),
);
vi.stubGlobal('errorMessage', String);
const { keepingAnswers, savedAnswers, takeStale, wasLost } = await import(
  '../app/composables/savedAnswers.js'
);

const AT = 'tippi-app://app';
const json = (value: unknown, status = 200) => Response.json(value, { status });
const lost = () => Promise.reject(new TypeError('The connection was lost'));

describe('saved answers', () => {
  const saved = new Map<string, string>();
  const store = {
    get: async (path: string) => saved.get(path),
    put: async (path: string, text: string) => void saved.set(path, text),
  };
  const engine = vi.fn<typeof fetch>();
  let connected = true;
  const read = keepingAnswers(engine, store, () => connected);
  const ask = async (path: string, init?: RequestInit) => (await read(AT + path, init)).json();

  beforeEach(() => {
    saved.clear();
    engine.mockReset();
    connected = true;
  });

  it('gives the last answer when the computer can’t be reached', async () => {
    engine.mockResolvedValueOnce(json(['old'])).mockResolvedValueOnce(json(['new']));
    expect(await ask('/v1/connectors?a=1')).toEqual(['old']);
    expect(await ask('/v1/connectors?a=1')).toEqual(['new']);
    connected = false;
    engine.mockImplementation(lost);
    expect(await ask('/v1/connectors?a=1')).toEqual(['new']);
    await expect(ask('/v1/connectors?a=2')).rejects.toThrow('lost');
  });

  it('shows chats at once until there is a connection, and never an old one after', async () => {
    engine.mockResolvedValueOnce(json(['old']));
    await ask('/v1/sessions');
    connected = false;
    expect(await ask('/v1/sessions')).toEqual(['old']);
    expect(engine).toHaveBeenCalledOnce();
    connected = true;
    // One lost message on the way is no reason to fail.
    engine.mockImplementationOnce(lost).mockResolvedValueOnce(json(['new']));
    expect(await ask('/v1/sessions')).toEqual(['new']);
    engine.mockImplementation(lost);
    await expect(ask('/v1/sessions')).rejects.toThrow('lost');
  });

  it('keeps no refusal, no file and no answer to a change', async () => {
    engine.mockResolvedValueOnce(json({ error: 'No' }, 404));
    expect((await read(`${AT}/v1/sessions/a/messages`)).status).toBe(404);
    engine.mockResolvedValueOnce(new Response('x', { headers: { 'content-type': 'text/html' } }));
    await read(`${AT}/v1/sessions/a/file`);
    engine.mockResolvedValueOnce(json({ id: 1 }));
    await read(`${AT}/v1/sessions`, { method: 'POST' });
    expect(saved.size).toBe(0);
    connected = false;
    engine.mockImplementation(lost);
    await expect(read(`${AT}/v1/sessions`, { method: 'POST' })).rejects.toThrow('lost');
  });

  it('says once that the page shows something from before the connection', async () => {
    engine.mockResolvedValueOnce(json(['old']));
    takeStale();
    await ask('/v1/agents/a');
    expect(takeStale()).toBe(false);
    connected = false;
    await ask('/v1/agents/a');
    expect([takeStale(), takeStale()]).toEqual([true, false]);
  });

  it('keeps no copy of what agents know about the user', async () => {
    engine.mockResolvedValueOnce(json(['secret']));
    expect(await ask('/v1/memories?projectId=a')).toEqual(['secret']);
    expect(saved.size).toBe(0);
  });

  it('never takes an old sign-in for the one under way', async () => {
    engine.mockResolvedValueOnce(json({ state: 'ready', sourceId: 'old' }));
    await ask('/v1/models/sign-in/codex');
    connected = false;
    engine.mockImplementation(lost);
    await expect(ask('/v1/models/sign-in/codex')).rejects.toThrow('lost');
  });

  it('leaves live events and a request that was given up on alone', async () => {
    const events = new Response('{}', { headers: { 'content-type': 'application/json' } });
    engine.mockResolvedValueOnce(events);
    expect(await read(`${AT}/v1/events`)).toBe(events);
    saved.set('/v1/connectors', '[]');
    connected = false;
    engine.mockImplementation(lost);
    await expect(ask('/v1/connectors', { signal: AbortSignal.abort() })).rejects.toThrow('lost');
  });

  it('answers although it can’t save', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const full = { get: store.get, put: () => Promise.reject(new Error('Full')) };
    engine.mockResolvedValueOnce(json(['a']));
    const answer = await keepingAnswers(engine, full, () => true)(`${AT}/v1/sessions`);
    expect(await answer.json()).toEqual(['a']);
    expect(warn).toHaveBeenCalledOnce();
  });
});

const CHAT = 'A'.repeat(26);
const GONE = 'B'.repeat(26);
const PROJECT = 'C'.repeat(26);
it('forgets what is left of deleted chats, projects and their jobs', async () => {
  const job = (id: string, sessionId: string) =>
    ({
      id,
      sessionId,
      projectId: PROJECT,
      agentId: CHAT,
      createdBy: null,
      name: 'Backup',
      instruction: 'Back up',
      rule: { kind: 'cron', cron: '0 9 * * *' },
      timeZone: null,
      ifMissed: 'skip',
      status: 'active',
      nextRuns: [],
      lastRun: null,
      connectors: [],
      createdAt: 1,
      updatedAt: 1,
    }) as unknown;
  const keep = [
    '/v1/sessions',
    '/v1/sessions?projectId=q',
    `/v1/sessions/${CHAT}/messages`,
    '/v1/projects',
    '/v1/projects/p/files',
    '/v1/scheduled-jobs?sessionId=b',
    '/v1/agents/b',
  ];
  for (const path of [...keep, '/v1/sessions/b/messages', '/v1/projects/q', '/v1/projects/q/files'])
    pages.set(path, '[]');
  pages.set('/v1/scheduled-jobs/1', JSON.stringify(job(CHAT, CHAT)));
  pages.set('/v1/scheduled-jobs/2', JSON.stringify(job(CHAT, GONE)));
  await savedAnswers.keepOnly({ chats: new Set([CHAT]), projects: new Set(['p']) });
  expect([...pages.keys()]).toEqual([...keep, '/v1/scheduled-jobs/1']);
});

it('tells a lost request from a refused one', async () => {
  const { TippiApiError } = await import('@tippi/sdk');
  for (const status of [408, 429, 500, 503])
    expect(wasLost(new TippiApiError(status, ''))).toBe(true);
  for (const status of [400, 404, 409, 413])
    expect(wasLost(new TippiApiError(status, ''))).toBe(false);
  expect(wasLost(new TypeError('The connection was lost'))).toBe(true);
});
