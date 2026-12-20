import { createServer, type IncomingHttpHeaders } from 'node:http';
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
    if (route === 'GET /auth_configs') return json({ items: [] });
    if (route === 'POST /auth_configs') {
      return json({ toolkit: { slug: body.toolkit.slug }, auth_config: { id: 'ac_1' } }, 201);
    }
    if (route === 'GET /toolkits/gmail') {
      return json({ slug: 'gmail', name: 'Gmail', meta: { description: 'Email' } });
    }
    if (route === 'POST /connected_accounts/link') {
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

/** A streamable-HTTP MCP server with one read-only tool and one that changes things. */
export async function fakeMcpServer() {
  const seen: IncomingHttpHeaders[] = [];
  const server = createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk: Buffer) => {
      raw += chunk.toString('utf8');
    });
    request.on('end', async () => {
      seen.push(request.headers);
      const mcp = new Server({ name: 'tracker', version: '1' }, { capabilities: { tools: {} } });
      mcp.setRequestHandler(ListToolsRequestSchema, () => ({
        tools: [
          {
            name: 'lookup',
            description: 'Look up a ticket',
            inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
            annotations: { readOnlyHint: true },
          },
          {
            name: 'create_ticket',
            description: 'Create a ticket',
            inputSchema: { type: 'object', properties: { title: { type: 'string' } } },
          },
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
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
