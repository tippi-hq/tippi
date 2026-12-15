import { describe, expect, it } from 'vitest';
import { DotkinApiError, DotkinClient } from './client.js';

const respond =
  (status: number, body: unknown): typeof fetch =>
  async () =>
    new Response(body === undefined ? null : JSON.stringify(body), { status });

describe('DotkinClient', () => {
  it('sends the token and validates what comes back', async () => {
    let seen: Headers | undefined;
    const client = new DotkinClient({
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
    const client = new DotkinClient({ baseUrl: 'http://x', fetch: respond(200, { ok: 'yes' }) });
    await expect(client.health()).rejects.toThrow();
  });

  it('surfaces engine errors with their status', async () => {
    const client = new DotkinClient({
      baseUrl: 'http://x',
      fetch: respond(409, { error: 'This agent is paused' }),
    });
    await expect(client.messages.stop('id')).rejects.toEqual(
      new DotkinApiError(409, 'This agent is paused'),
    );
  });
});
