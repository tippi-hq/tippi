import { describe, expect, it } from 'vitest';
import { TippiApiError, TippiClient } from './client.js';

const respond =
  (status: number, body: unknown): typeof fetch =>
  async () =>
    new Response(body === undefined ? null : JSON.stringify(body), { status });

describe('TippiClient', () => {
  it('sends the token and validates what comes back', async () => {
    let seen: Headers | undefined;
    const client = new TippiClient({
      baseUrl: 'http://127.0.0.1:1',
      token: 'secret',
      fetch: async (_url, init) => {
        seen = new Headers(init?.headers);
        return new Response(JSON.stringify({ ok: true, version: '0.1.0', apiVersion: 'v1' }));
      },
    });
    expect(await client.health()).toEqual({ ok: true, version: '0.1.0', apiVersion: 'v1' });
    expect(seen?.get('authorization')).toBe('Bearer secret');
  });

  it('rejects responses that do not match the protocol', async () => {
    const client = new TippiClient({ baseUrl: 'http://x', fetch: respond(200, { ok: 'yes' }) });
    await expect(client.health()).rejects.toThrow();
  });

  it('searches memories with an encoded query', async () => {
    let seen = '';
    const client = new TippiClient({
      baseUrl: 'http://x',
      fetch: async (url) => {
        seen = String(url);
        return new Response('[]');
      },
    });
    expect(await client.memories.list({ q: 'early calls & more' })).toEqual([]);
    expect(seen).toBe('http://x/v1/memories?q=early+calls+%26+more');
  });

  it('starts a connector sign-in and validates the link it returns', async () => {
    let seen: { url: string; body: unknown } | undefined;
    const connector = {
      id: '01J00000000000000000000000',
      key: 'gmail',
      kind: 'composio',
      name: 'Gmail',
      label: '',
      status: 'pending',
      detail: 'Composio · gmail',
      permissions: { tools: [], scopes: [] },
      createdAt: 1,
    };
    const client = new TippiClient({
      baseUrl: 'http://x',
      fetch: async (url, init) => {
        seen = { url: String(url), body: JSON.parse(String(init?.body)) };
        return new Response(JSON.stringify({ connector, redirectUrl: 'https://link.test/a' }));
      },
    });
    const started = await client.connectors.connect({ toolkit: 'gmail' });
    expect(started.redirectUrl).toBe('https://link.test/a');
    expect(seen).toEqual({
      url: 'http://x/v1/connectors/composio/connect',
      body: { toolkit: 'gmail' },
    });
  });

  it('reads update status and saves the install setting', async () => {
    const calls: { method?: string; url: string; body?: unknown }[] = [];
    const status = {
      version: '0.1.11',
      build: 11,
      enabled: true,
      install: 'ask',
      checkedAt: 1,
      notesUrl: 'https://github.com/tippi-hq/tippi/releases/tag/v0.1.11',
      state: { kind: 'rolled-back', build: 12 },
      updated: null,
    };
    const client = new TippiClient({
      baseUrl: 'http://x',
      fetch: async (url, init) => {
        calls.push({
          method: init?.method,
          url: String(url),
          body: init?.body && JSON.parse(String(init.body)),
        });
        return new Response(init?.method === 'GET' ? JSON.stringify(status) : null, {
          status: init?.method === 'GET' ? 200 : 204,
        });
      },
    });
    expect(await client.updates.status()).toEqual(status);
    await client.updates.setSettings({ install: 'auto' });
    expect(calls[1]).toEqual({
      method: 'PUT',
      url: 'http://x/v1/updates/settings',
      body: { install: 'auto' },
    });
  });

  it('surfaces engine errors with their status', async () => {
    const client = new TippiClient({
      baseUrl: 'http://x',
      fetch: respond(409, { error: 'This agent is paused' }),
    });
    await expect(client.messages.stop('id')).rejects.toEqual(
      new TippiApiError(409, 'This agent is paused'),
    );
  });
});
