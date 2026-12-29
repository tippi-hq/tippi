import { afterEach, describe, expect, it, vi } from 'vitest';
import { McpClients, McpUnreachableError, SignInNeededError } from './mcp-clients.js';
import { renewSignIn, startSignIn } from './mcp-sign-in.js';

vi.mock('node:dns/promises', () => ({
  lookup: async () => [
    { address: '203.0.113.5', family: 4 },
    { address: '127.0.0.1', family: 4 },
  ],
}));

// Public addresses, so nothing is looked up.
const SERVER = 'https://203.0.113.5/mcp';
const ORIGIN = 'https://203.0.113.5';
const metadata = {
  issuer: ORIGIN,
  authorization_endpoint: `${ORIGIN}/authorize`,
  token_endpoint: `${ORIGIN}/token`,
  registration_endpoint: `${ORIGIN}/register`,
  response_types_supported: ['code'],
};

/** A public server with this sign-in. Returns the requests it was sent. */
function serve(change: Record<string, unknown>, document = 'oauth-authorization-server') {
  const sent: { url: string; body: unknown }[] = [];
  vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    sent.push({ url, body });
    if (url.includes(document)) return Response.json({ ...metadata, ...change });
    if (url.endsWith('/register')) return Response.json({ ...body, client_id: 'client-1' });
    return new Response(null, { status: 404 });
  });
  return sent;
}

const start = (server = SERVER) =>
  startSignIn('Tracker', server, {}, 'http://localhost:1/connectors/sign-in');

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('startSignIn, for a public server', () => {
  it('sends the browser to its sign-in page', async () => {
    serve({});
    expect((await start()).url).toMatch(/^https:\/\/203\.0\.113\.5\/authorize\?/);
  });

  it('never opens a page on this computer, its network or without https', async () => {
    for (const page of [
      'https://127.0.0.1:9000/authorize',
      'https://192.168.1.1/authorize',
      'http://203.0.113.5/authorize',
    ]) {
      serve({ authorization_endpoint: page });
      await expect(start()).rejects.toThrow();
    }
  });

  it('never asks a private address for anything', async () => {
    const sent = serve({ registration_endpoint: 'https://127.0.0.1:9000/register' });
    await expect(start()).rejects.toThrow('off limits');
    expect(sent.map(({ url }) => url)).not.toContain('https://127.0.0.1:9000/register');
  });

  it('is never redirected to another server', async () => {
    for (const from of ['/.well-known/oauth-authorization-server', '/register']) {
      const sent = serve({});
      const answer = fetch;
      const location = 'https://127.0.0.1:9000/inside';
      vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
        if (!String(input).endsWith(from)) return answer(input, init);
        // As the real one does, unless told not to.
        if (init?.redirect !== 'manual') return answer(location, init);
        return new Response(null, { status: 307, headers: { location } });
      });
      await expect(start()).rejects.toThrow();
      expect(sent.map(({ url }) => url)).not.toContain(location);
    }
  });

  it('doesn’t take a server for a local one because one of its addresses is', async () => {
    const issuer = 'https://both.example';
    const page = 'http://192.168.1.1/authorize';
    const sent = serve({ issuer, authorization_endpoint: page });
    await expect(start(`${issuer}/mcp`)).rejects.toThrow('off limits');
    expect(sent).toEqual([]);
  });

  it('asks to renew sign-ins, unless the server says it can’t', async () => {
    const asked = async (change: Record<string, unknown>) => {
      const sent = serve(change);
      await start();
      return sent.at(-1)?.body;
    };
    expect(await asked({})).toMatchObject({ grant_types: ['authorization_code', 'refresh_token'] });
    expect(await asked({ grant_types_supported: ['authorization_code'] })).toMatchObject({
      grant_types: ['authorization_code'],
    });
  });

  it('registers without a secret only where the server says it can', async () => {
    const asked = async (methods?: string[]) => {
      const sent = serve({ token_endpoint_auth_methods_supported: methods });
      await start();
      return sent.at(-1)?.body;
    };
    const method = (name: string) => ({ token_endpoint_auth_method: name });
    expect(await asked(['client_secret_post', 'none'])).toMatchObject(method('none'));
    expect(await asked(['client_secret_post'])).toMatchObject(method('client_secret_post'));
    expect(await asked()).toMatchObject(method('client_secret_basic'));
  });

  it('refuses an answer that doesn’t say who it is from, when the server always says', async () => {
    const isSaid = { authorization_response_iss_parameter_supported: true };
    const openId = {
      jwks_uri: `${ORIGIN}/keys`,
      subject_types_supported: ['public'],
      id_token_signing_alg_values_supported: ['RS256'],
    };
    for (const document of ['oauth-authorization-server', 'openid-configuration']) {
      serve({ ...isSaid, ...openId }, document);
      const { finish } = await start();
      await expect(finish({ code: 'code-1' })).rejects.toThrow('Another server answered');
    }
  });
});

it('opens only web pages, even for a server on this computer', async () => {
  const issuer = 'http://127.0.0.1:9000';
  serve({ issuer, authorization_endpoint: `${issuer}/authorize` });
  expect((await start(`${issuer}/mcp`)).url).toContain(`${issuer}/authorize?`);
  serve({ issuer, authorization_endpoint: 'smb://127.0.0.1/share' });
  await expect(start(`${issuer}/mcp`)).rejects.toThrow('must be a web page');
});

it('doesn’t repeat what a server says when a renewal goes wrong', async () => {
  vi.stubGlobal('fetch', async () => new Response('you sent refresh-1', { status: 500 }));
  const renewed = renewSignIn({
    serverUrl: SERVER,
    issuer: ORIGIN,
    metadata,
    client: { client_id: 'client-1', redirect_uris: [] },
    tokens: { access_token: 'access-1', refresh_token: 'refresh-1', token_type: 'Bearer' },
  });
  await expect(renewed).rejects.toThrow(/^Could not renew the sign-in$/);
});

it('stops asking an SSE server that refused', async () => {
  vi.useFakeTimers();
  const send = vi.fn(async (_url: unknown, init?: RequestInit) => {
    return new Response(null, { status: init?.method === 'POST' ? 405 : 401 });
  });
  vi.stubGlobal('fetch', send);
  const tools = new McpClients().tools({
    transport: 'http',
    url: 'https://203.0.113.5/sse',
    headers: {},
  });
  await expect(tools).rejects.toBeInstanceOf(SignInNeededError);
  await vi.advanceTimersByTimeAsync(30_000);
  // The current transport, then the older one.
  expect(send).toHaveBeenCalledTimes(2);
});

it('tries the current transport first, whatever the address looks like', async () => {
  const methods: (string | undefined)[] = [];
  const post = vi.fn(async (_url: unknown, init?: RequestInit) => {
    methods.push(init?.method);
    const request = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
    if (init?.method !== 'POST') return new Response(null, { status: 405 });
    if (request.id === undefined) return new Response(null, { status: 202 });
    const result = {
      initialize: {
        protocolVersion: '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'modern', version: '1' },
      },
      'tools/list': { tools: [{ name: 'look', inputSchema: { type: 'object' } }] },
    }[request.method as string];
    return Response.json({ jsonrpc: '2.0', id: request.id, result });
  });
  vi.stubGlobal('fetch', post);
  const url = 'https://203.0.113.5/sse';
  const tools = await new McpClients().tools({ transport: 'http', url, headers: {} });
  expect(tools.map((tool) => tool.name)).toEqual(['look']);
  expect(methods[0]).toBe('POST');
});

it('gives up on an SSE server that never says where to send requests', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', async (_url: unknown, init?: RequestInit) => {
    if (init?.method === 'POST') return new Response(null, { status: 405 });
    return new Response(new ReadableStream(), { headers: { 'content-type': 'text/event-stream' } });
  });
  const tools = new McpClients().tools({
    transport: 'http',
    url: 'https://203.0.113.5/sse',
    headers: {},
  });
  const failed = expect(tools).rejects.toBeInstanceOf(McpUnreachableError);
  await vi.advanceTimersByTimeAsync(60_000);
  await failed;
});
