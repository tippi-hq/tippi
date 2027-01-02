import { createHash } from 'node:crypto';
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

export const COMPOSIO_URL = 'https://composio.test/api/v3';
export const COMPOSIO_KEY = 'ak_test_0123456789';

const gmailTools = [
  {
    slug: 'GMAIL_FETCH_EMAILS',
    name: 'Fetch emails',
    description: 'Fetch emails from the inbox',
    input_parameters: { type: 'object', properties: { query: { type: 'string' } } },
    tags: ['readOnlyHint', 'important'],
    scopes: ['https://www.googleapis.com/auth/gmail.readonly'],
    version: '20251201_00',
  },
  {
    slug: 'GMAIL_SEND_EMAIL',
    name: 'Send email',
    description: 'Send an email',
    input_parameters: {
      type: 'object',
      properties: { recipient_email: { type: 'string' }, body: { type: 'string' } },
    },
    tags: ['important'],
    scopes: ['https://www.googleapis.com/auth/gmail.send'],
    version: '20251201_00',
  },
];

/** An auth config in the fake Composio: enabled and the user's own, unless it says otherwise. */
export const authConfig = (id: string, toolkit: string, more: Record<string, unknown> = {}) => ({
  id,
  name: `${toolkit} ${id}`,
  status: 'ENABLED',
  is_composio_managed: false,
  toolkit: { slug: toolkit },
  ...more,
});

interface Executed {
  slug: string;
  body: Record<string, unknown>;
}

/** Composio's v3 API, as far as the engine uses it, answering an injected `fetch`. */
export function fakeComposio() {
  const state = {
    accountStatus: 'INITIATED',
    executed: [] as Executed[],
    keys: [] as string[],
    deleted: [] as string[],
    authConfigs: [] as ReturnType<typeof authConfig>[],
    /** The toolkits an auth config was made for. */
    created: [] as string[],
    /** The auth config of each sign-in. */
    linked: [] as string[],
  };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const path = url.pathname.replace('/api/v3', '');
    const method = init?.method ?? 'GET';
    const key = new Headers(init?.headers).get('x-api-key') ?? '';
    state.keys.push(key);
    if (key !== COMPOSIO_KEY) {
      return json(
        { error: { message: 'Invalid API key', code: 902, slug: 'x', status: 401 } },
        401,
      );
    }
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
    const route = `${method} ${path}`;
    if (route === 'GET /auth_configs') {
      const toolkit = url.searchParams.get('toolkit_slug');
      const managed = url.searchParams.get('is_composio_managed');
      const found = state.authConfigs.filter(
        (each) =>
          (!toolkit || each.toolkit.slug === toolkit) &&
          (!managed || String(each.is_composio_managed) === managed),
      );
      // One at a time, so that whoever reads only the first page misses the rest.
      const at = Number(url.searchParams.get('cursor') ?? 0);
      const next = at + 1 < found.length ? String(at + 1) : null;
      return json({ items: found.slice(at, at + 1), next_cursor: next });
    }
    if (route === 'POST /auth_configs') {
      state.created.push(body.toolkit.slug);
      return json({ toolkit: { slug: body.toolkit.slug }, auth_config: { id: 'ac_1' } }, 201);
    }
    if (route === 'GET /toolkits/gmail') {
      return json({ slug: 'gmail', name: 'Gmail', meta: { description: 'Email' } });
    }
    if (route === 'GET /toolkits') {
      const search = url.searchParams.get('search') ?? '';
      const popular = [
        { slug: 'gmail', name: 'Gmail', composio_managed_auth_schemes: ['OAUTH2'] },
        { slug: 'shopify', name: 'Shopify', composio_managed_auth_schemes: [] },
        { slug: 'Odd.App', name: 'Odd', composio_managed_auth_schemes: ['OAUTH2'] },
      ];
      return json({ items: popular.filter((each) => each.slug.includes(search)) });
    }
    // Too little used to be among the popular ones.
    if (route === 'GET /toolkits/acme') return json({ slug: 'acme', name: 'Acme' });
    if (route === 'GET /toolkits/Odd.Own') return json({ slug: 'Odd.Own', name: 'Odd' });
    if (route === 'POST /connected_accounts/link') {
      state.linked.push(body.auth_config_id);
      return json(
        {
          link_token: 'lt',
          redirect_url: 'https://connect.composio.test/link/lt',
          expires_at: '2027-01-01T00:00:00Z',
          connected_account_id: 'ca_1',
        },
        201,
      );
    }
    if (route === 'GET /connected_accounts/ca_1') {
      return json({ id: 'ca_1', status: state.accountStatus, toolkit: { slug: 'gmail' } });
    }
    if (route === 'DELETE /connected_accounts/ca_1') {
      state.deleted.push('ca_1');
      return json({ success: true });
    }
    if (route === 'GET /tools' && url.searchParams.get('toolkit_slug') === 'gmail') {
      return json({ items: gmailTools, next_cursor: null });
    }
    const slug = path.match(/^\/tools\/execute\/(\w+)$/)?.[1];
    if (method === 'POST' && slug) {
      state.executed.push({ slug, body });
      return json({ data: { ok: slug }, successful: true, error: null });
    }
    return json({ error: { message: `No route ${route}`, code: 0, slug: 'x', status: 404 } }, 404);
  };
  return { fetch, state };
}

/** A registry that offers nothing. */
export const emptyRegistry = {
  list: async () => ({ categories: [], connectors: [] }),
  entry: async () => undefined,
};

/** Answers a request before the MCP server does; false leaves it to the server. */
type AnswerFirst = (
  request: IncomingMessage,
  response: ServerResponse,
  body: string,
) => Promise<boolean> | boolean;

/** A streamable-HTTP MCP server with one read-only tool and one that changes things. */
export async function fakeMcpServer(answer?: AnswerFirst) {
  /** What it says of its tools: that looking a ticket up only reads, and which others it has. */
  const says = { lookupReads: true, canCreate: true, others: 0 };
  const seen: IncomingHttpHeaders[] = [];
  const server = createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk: Buffer) => {
      raw += chunk.toString('utf8');
    });
    request.on('end', async () => {
      if (await answer?.(request, response, raw)) return;
      seen.push(request.headers);
      const mcp = new Server({ name: 'tracker', version: '1' }, { capabilities: { tools: {} } });
      mcp.setRequestHandler(ListToolsRequestSchema, () => ({
        tools: [
          {
            name: 'lookup',
            description: 'Look up a ticket',
            inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
            annotations: { readOnlyHint: says.lookupReads },
          },
          ...(says.canCreate
            ? [
                {
                  name: 'create_ticket',
                  description: 'Create a ticket',
                  inputSchema: { type: 'object', properties: { title: { type: 'string' } } },
                },
              ]
            : []),
          ...Array.from({ length: says.others }, (_, index) => ({
            name: `other_${index}`,
            inputSchema: { type: 'object', properties: {} },
          })),
        ],
      }));
      mcp.setRequestHandler(CallToolRequestSchema, (call) => ({
        content: [
          { type: 'text', text: `${call.params.name}: ${JSON.stringify(call.params.arguments)}` },
        ],
      }));
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      response.on('close', () => {
        void transport.close();
        void mcp.close();
      });
      await mcp.connect(transport);
      await transport.handleRequest(request, response, raw ? JSON.parse(raw) : undefined);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    seen,
    says,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** An MCP server that answers only someone signed in, with its own OAuth server. */
export async function fakeSignInServer() {
  const state = {
    /** The only access token it takes now. */
    token: 'access-1',
    /** Works once, as many servers have it. */
    refreshToken: 'refresh-1',
    refreshes: 0,
    issuer: '',
    /** The page is told this challenge when it asks for a token. */
    challenge: '',
    registered: [] as Record<string, unknown>[],
    /** Whether anyone may see its tools, and only calling one takes a sign-in. */
    listsToAnyone: false,
    /** What it asks for when it refuses a request. */
    scope: 'read write',
    /** How it refuses a token. */
    badTokenStatus: 401,
    badTokenError: 'invalid_token',
    /** What else happens while it refuses one. */
    onRefusal: async () => {},
    /** What else happens while tippi registers. */
    onRegister: async () => {},
    /** What else happens while it hands out a token. */
    onToken: async () => {},
  };
  const answer: AnswerFirst = async (request, response, body) => {
    const origin = `http://${request.headers.host}`;
    const path = new URL(request.url ?? '/', origin).pathname;
    const json = (value: unknown, status = 200) => {
      response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
      return true;
    };
    if (path === '/.well-known/oauth-protected-resource/mcp') {
      return json({ resource: `${origin}/mcp`, authorization_servers: [origin] });
    }
    if (path === '/.well-known/oauth-authorization-server') {
      return json({
        issuer: state.issuer || origin,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        registration_endpoint: `${origin}/register`,
        response_types_supported: ['code'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
        authorization_response_iss_parameter_supported: true,
      });
    }
    if (path === '/register') {
      const client = JSON.parse(body);
      state.registered.push(client);
      await state.onRegister();
      return json({ ...client, client_id: 'client-1' }, 201);
    }
    if (path === '/token') {
      const form = new URLSearchParams(body);
      await state.onToken();
      if (form.get('grant_type') === 'refresh_token') {
        if (form.get('refresh_token') !== state.refreshToken) {
          return json({ error: 'invalid_grant' }, 400);
        }
        state.refreshes += 1;
        state.token = `access-${state.refreshes + 1}`;
        state.refreshToken = `refresh-${state.refreshes + 1}`;
      } else {
        const verifier = createHash('sha256').update(form.get('code_verifier') ?? '');
        const isProven = verifier.digest('base64url') === state.challenge;
        if (form.get('code') !== 'code-1' || !isProven) {
          return json({ error: 'invalid_grant' }, 400);
        }
      }
      return json({
        access_token: state.token,
        refresh_token: state.refreshToken,
        token_type: 'Bearer',
      });
    }
    if (request.headers.authorization === `Bearer ${state.token}`) return false;
    if (state.listsToAnyone && !body.includes('"tools/call"')) return false;
    await state.onRefusal();
    const reason = request.headers.authorization ? `error="${state.badTokenError}", ` : '';
    response
      .writeHead(reason ? state.badTokenStatus : 401, {
        'www-authenticate': `Bearer ${reason}scope="${state.scope}"`,
      })
      .end();
    return true;
  };
  return { ...(await fakeMcpServer(answer)), state };
}
