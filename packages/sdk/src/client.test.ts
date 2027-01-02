import { MAX_UPLOAD_BYTES } from '@tippi/protocol';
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

  it('reads found models a phone kept from before they said whether they are ready', async () => {
    const kept = [{ kind: 'ollama', baseUrl: 'http://localhost:11434', models: [] }];
    const client = new TippiClient({ baseUrl: 'http://x', fetch: respond(200, kept) });
    expect(await client.models.detect()).toMatchObject([{ kind: 'ollama', ready: true }]);
  });

  it('reads chats from an engine, or kept by a phone, from before pins (#17)', async () => {
    const id = '01J00000000000000000000000';
    const chat = {
      id,
      projectId: id,
      agentId: id,
      title: 'Plan',
      createdAt: 1,
      updatedAt: 1,
      unread: false,
      permissionMode: null,
      archivedAt: null,
    };
    const client = new TippiClient({ baseUrl: 'http://x', fetch: respond(200, [chat]) });
    expect(await client.sessions.list()).toMatchObject([{ id, pinnedAt: null }]);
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

  it('uploads a file in pieces, from where it was', async () => {
    const MB = 1024 * 1024;
    const session = '01J00000000000000000000000';
    const upload = '4d6f1a52-8f6e-4c43-9a51-6f0f3a1c2b3d';
    const attachment = { name: 'a.bin', path: 'a.bin', mediaType: 'x/y', size: 2.5 * MB };
    const calls: string[] = [];
    let size = MB;
    let isAttached = false;
    const client = new TippiClient({
      baseUrl: 'http://x',
      fetch: async (url, init) => {
        const { pathname, search } = new URL(String(url));
        const body = init?.body instanceof Blob ? init.body.size : 0;
        calls.push(`${init?.method} ${pathname}${search} ${body}`);
        if (init?.method === 'POST') isAttached = true;
        else size += body;
        const progress = { size, ...(isAttached && { attachment }) };
        return new Response(JSON.stringify(init?.method === 'POST' ? attachment : progress));
      },
    });
    const file = new Blob([new Uint8Array(2.5 * MB)]);
    const send = () => client.sessions.uploadInPieces(session, file, 'a.bin', upload);
    expect(await send()).toEqual(attachment);
    expect(calls).toEqual([
      `GET /v1/uploads/${upload} 0`,
      `PUT /v1/uploads/${upload}?at=${MB} ${MB}`,
      `PUT /v1/uploads/${upload}?at=${2 * MB} ${MB / 2}`,
      `POST /v1/sessions/${session}/uploads?name=a.bin&upload=${upload} 0`,
    ]);
    // Its answer was lost, so it is asked again.
    expect(await send()).toEqual(attachment);
    expect(calls).toHaveLength(5);
    const empty = client.sessions.uploadInPieces(session, new Blob([]), 'a.txt', upload);
    await expect(empty).rejects.toThrow('a.txt is empty');
    const large = client.sessions.uploadInPieces(
      session,
      new Blob([new Uint8Array(MAX_UPLOAD_BYTES + 1)]),
      'b.mov',
      upload,
    );
    await expect(large).rejects.toMatchObject({ status: 413 });
    expect(calls).toHaveLength(5);
  });

  it('sends and attaches nothing more of a file that is taken back', async () => {
    const stop = new AbortController();
    const calls: string[] = [];
    const client = new TippiClient({
      baseUrl: 'http://x',
      fetch: async (_, init) => {
        calls.push(init?.method ?? '');
        if (init?.method === 'PUT') stop.abort();
        return new Response(JSON.stringify({ size: calls.length - 1 }));
      },
    });
    const sending = client.sessions.uploadInPieces(
      '01J00000000000000000000000',
      new Blob(['a']),
      'a.txt',
      '4d6f1a52-8f6e-4c43-9a51-6f0f3a1c2b3d',
      stop.signal,
    );
    await expect(sending).rejects.toMatchObject({ name: 'AbortError' });
    expect(calls).toEqual(['GET', 'PUT']);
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
    const input = { toolkit: 'gmail', authConfigId: 'ac_1' };
    const started = await client.connectors.connect(input);
    expect(started.redirectUrl).toBe('https://link.test/a');
    expect(seen).toEqual({
      url: 'http://x/v1/connectors/composio/connect',
      body: input,
    });
  });

  it('asks which auth configs an app can be connected with', async () => {
    const choices = [{ id: 'ac_1', name: 'Work' }];
    let seen: string | undefined;
    const client = new TippiClient({
      baseUrl: 'http://x',
      fetch: async (url) => {
        seen = String(url);
        return Response.json(choices);
      },
    });
    expect(await client.connectors.authConfigs('gmail')).toEqual(choices);
    expect(seen).toBe('http://x/v1/connectors/composio/toolkits/gmail/auth-configs');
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
