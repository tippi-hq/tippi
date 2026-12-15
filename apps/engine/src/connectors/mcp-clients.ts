import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { z } from 'zod';

/** Tools taken from one MCP server, so the model isn't flooded. */
export const TOOLS_PER_SERVER = 40;
const CALL_TIMEOUT_MS = 120_000;

/** How to reach a server. Header and environment values come from the vault. */
export type McpTarget =
  | { transport: 'http'; url: string; headers: Record<string, string> }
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
      pending = target().then(connect);
      this.#clients.set(serverId, pending);
      pending.then(
        (client) => {
          client.onclose = () => this.#clients.delete(serverId);
        },
        () => this.#clients.delete(serverId),
      );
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
  const client = new Client({ name: 'dotkin', version: '1' });
  try {
    if (target.transport === 'http') {
      const { StreamableHTTPClientTransport } = await import(
        '@modelcontextprotocol/sdk/client/streamableHttp.js'
      );
      await client.connect(
        new StreamableHTTPClientTransport(new URL(target.url), {
          requestInit: { headers: target.headers },
        }),
      );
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
    const reason = error instanceof Error ? `: ${error.message}` : '';
    throw new McpUnreachableError(`Could not connect to the MCP server${reason}`, { cause: error });
  }
  return client;
}
