import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import { z } from 'zod';

/** Tools taken from one MCP server, so the model isn't flooded. */
export const TOOLS_PER_SERVER = 50;
const CALL_TIMEOUT_MS = 120_000;
const SSE_CONNECT_TIMEOUT_MS = 30_000;

/** The access token of a server the user signed in to. */
export interface AccessToken {
  current(): Promise<string>;
  /** A new one in place of the one refused; undefined once the user must sign in again. */
  renew(refused: string): Promise<string | undefined>;
}

/** How to reach a server. Header and environment values come from the vault. */
export type McpTarget =
  | { transport: 'http'; url: string; headers: Record<string, string>; token?: AccessToken }
  | { transport: 'stdio'; command: string; args: string[]; env: Record<string, string> };

const McpToolInfo = z.object({
  name: z.string(),
  title: z.string().optional(),
  description: z.string().optional(),
  inputSchema: z.looseObject({ type: z.literal('object') }),
  annotations: z.object({ readOnlyHint: z.boolean().optional() }).optional(),
});
export type McpToolInfo = z.infer<typeof McpToolInfo>;

const McpResult = z.object({
  content: z
    .array(z.looseObject({ type: z.string(), text: z.string().optional() }))
    .optional()
    .default([]),
  structuredContent: z.record(z.string(), z.unknown()).optional(),
  isError: z.boolean().optional(),
});

export class McpUnreachableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'McpUnreachableError';
  }
}

/** What a server says about its sign-in when it refuses a request. */
export interface SignInChallenge {
  resourceMetadataUrl?: URL;
  scope?: string;
}

/** The server answers only someone signed in, or refused the key or token it was sent. */
export class SignInNeededError extends Error {
  constructor(readonly challenge: SignInChallenge) {
    super('The MCP server wants a sign-in');
    this.name = 'SignInNeededError';
  }
}

/**
 * Connections to MCP servers, opened on first use and kept until the engine stops. Command
 * servers run on this Mac as the user, like the CLI agents; their output is data, never orders.
 */
export class McpClients {
  readonly #clients = new Map<string, Promise<Client>>();

  /** Connect once to read the server's tools, then disconnect. */
  async tools(target: McpTarget): Promise<McpToolInfo[]> {
    const client = await connect(target);
    try {
      const tools: McpToolInfo[] = [];
      let cursor: string | undefined;
      do {
        const page = await client.listTools(cursor ? { cursor } : undefined);
        tools.push(...z.array(McpToolInfo).parse(page.tools));
        cursor = page.nextCursor;
      } while (cursor && tools.length < TOOLS_PER_SERVER);
      return tools.slice(0, TOOLS_PER_SERVER);
    } finally {
      await client.close();
    }
  }

  /** Call a tool. Text and structured results come back; anything else is named, not passed. */
  async call(
    serverId: string,
    target: () => Promise<McpTarget>,
    name: string,
    input: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<unknown> {
    let pending = this.#clients.get(serverId);
    if (!pending) {
      const opening = target().then(connect);
      pending = opening;
      this.#clients.set(serverId, opening);
      // Another may have been opened in its place by the time this one has closed.
      const forget = () => {
        if (this.#clients.get(serverId) === opening) this.#clients.delete(serverId);
      };
      opening.then((client) => {
        client.onclose = forget;
      }, forget);
    }
    const client = await pending;
    const raw = await client.callTool({ name, arguments: input }, undefined, {
      signal,
      timeout: CALL_TIMEOUT_MS,
    });
    const result = McpResult.parse(raw);
    const text = result.content
      .map((part) => (part.type === 'text' ? (part.text ?? '') : `[${part.type} omitted]`))
      .join('\n');
    if (result.isError) throw new Error(text || `${name} failed`);
    return result.structuredContent ? { text, structured: result.structuredContent } : { text };
  }

  async close(serverId: string): Promise<void> {
    const pending = this.#clients.get(serverId);
    this.#clients.delete(serverId);
    // A connection that never opened was already reported to its caller, and has nothing to close.
    await (await pending?.catch(() => undefined))?.close();
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.#clients.keys()].map((id) => this.close(id)));
  }
}

/** The MCP SDK loads only when a server is used: boot must stay under 1 s. */
async function connect(target: McpTarget): Promise<Client> {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const client = new Client({ name: 'tippi', version: '1' });
  // Kept because the SSE transport reports only that its request failed.
  let refusal: SignInNeededError | undefined;
  try {
    if (target.transport === 'http') {
      const url = new URL(target.url);
      const options = {
        requestInit: { headers: target.headers },
        fetch: await signedFetch(target.token, (error) => {
          refusal = error;
        }),
      };
      const { StreamableHTTPClientTransport, StreamableHTTPError } = await import(
        '@modelcontextprotocol/sdk/client/streamableHttp.js'
      );
      try {
        await client.connect(new StreamableHTTPClientTransport(url, options));
      } catch (error) {
        // Servers of the older transport turn down the newer one's request, and mark their path.
        const isOlder =
          url.pathname.endsWith('/sse') &&
          error instanceof StreamableHTTPError &&
          [400, 404, 405].includes(error.code ?? 0);
        if (!isOlder) throw error;
        await client.close();
        const { SSEClientTransport } = await import('@modelcontextprotocol/sdk/client/sse.js');
        const connected = client.connect(new SSEClientTransport(url, options));
        // The SDK's own time limit starts only once the server has said where to send requests.
        await within(SSE_CONNECT_TIMEOUT_MS, connected);
      }
    } else {
      const { StdioClientTransport, getDefaultEnvironment } = await import(
        '@modelcontextprotocol/sdk/client/stdio.js'
      );
      await client.connect(
        new StdioClientTransport({
          command: target.command,
          args: target.args,
          env: { ...getDefaultEnvironment(), ...target.env },
          // Its stderr could hold the user's data; it is not ours to log.
          stderr: 'ignore',
        }),
      );
    }
  } catch (error) {
    // The SSE transport would go on trying.
    await client.close();
    if (refusal) throw refusal;
    const reason = error instanceof Error ? `: ${error.message}` : '';
    throw new McpUnreachableError(`Could not connect to the MCP server${reason}`, { cause: error });
  }
  return client;
}

async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('It took too long to answer')), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/** Sends the access token, renews it once when refused, and says when a sign-in is needed. */
async function signedFetch(
  token: AccessToken | undefined,
  onRefusal: (error: SignInNeededError) => void,
): Promise<FetchLike> {
  const { extractWWWAuthenticateParams } = await import('@modelcontextprotocol/sdk/client/auth.js');
  // GitHub answers 400, not 401, to a token that doesn't look like one of its own.
  const isRefusal = (response: Response) =>
    response.status === 401 ||
    (response.status === 400 && extractWWWAuthenticateParams(response).error === 'invalid_token');
  return async (url, init) => {
    const send = (value: string | undefined) => {
      const headers = new Headers(init?.headers);
      if (value) headers.set('authorization', `Bearer ${value}`);
      return fetch(url, { ...init, headers });
    };
    const value = await token?.current();
    let response = await send(value);
    if (!isRefusal(response)) return response;
    const renewed = value && (await token?.renew(value));
    if (renewed) {
      await response.body?.cancel();
      response = await send(renewed);
      if (!isRefusal(response)) return response;
    }
    const { resourceMetadataUrl, scope } = extractWWWAuthenticateParams(response);
    await response.body?.cancel();
    const error = new SignInNeededError({ resourceMetadataUrl, scope });
    onRefusal(error);
    throw error;
  };
}
