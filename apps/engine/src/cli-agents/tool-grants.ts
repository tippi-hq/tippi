import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { newId } from '../ids.js';
import { Screenshot, splitPageImages, type ToolOutput, toolLabel } from '../tools/run-tool.js';
import { type EngineTool, modelInput } from '../tools/tool.js';

/** The MCP server name CLI agents see; their tool names become `mcp__tippi__<tool>`. */
export const GRANT_SERVER_NAME = 'tippi';
export const MCP_PATH = '/mcp';

export interface ToolCallReport {
  callId: string;
  tool: string;
  label: string;
  /** Aborted when the agent hangs up on the call before it is answered. */
  signal: AbortSignal;
}

export interface GrantSpec {
  tools: readonly EngineTool[];
  /** Runs one call inside the task that holds the grant: checks, journaling, approvals. */
  run(tool: EngineTool, input: unknown, call: ToolCallReport): Promise<ToolOutput>;
}

export interface Grant {
  /** What to hand an ACP agent in `session/new`. */
  server: { type: 'http'; name: string; url: string; headers: { name: string; value: string }[] };
  /** No call gets through until `lend`. */
  revoke(): void;
  /** Lend another task's tools under the same token, to an agent left open since the last. */
  lend(spec: GrantSpec): void;
}

const CallToolParams = z.object({
  name: z.string(),
  arguments: z.record(z.string(), z.unknown()).optional(),
});

/**
 * Lends a task's tools to a CLI agent (Claude Code, Codex, Antigravity) for one prompt, over
 * MCP. Each grant has its own random token, so the agent never holds the engine's API token and
 * can only call the tools that task may use, and only while it runs.
 */
export class ToolGrants {
  readonly #grants = new Map<string, GrantSpec>();

  constructor(private readonly baseUrl: () => string) {}

  grant(spec: GrantSpec): Grant {
    const token = randomBytes(32).toString('base64url');
    this.#grants.set(token, spec);
    return {
      server: {
        type: 'http',
        name: GRANT_SERVER_NAME,
        url: `${this.baseUrl()}${MCP_PATH}`,
        headers: [{ name: 'Authorization', value: `Bearer ${token}` }],
      },
      revoke: () => this.#grants.delete(token),
      lend: (next) => this.#grants.set(token, next),
    };
  }

  /** Serve one MCP request. Stateless: every request carries its grant token. */
  async handle(request: IncomingMessage, response: ServerResponse, body: unknown): Promise<void> {
    const spec = this.#find(request.headers.authorization);
    if (!spec) {
      response.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"grant"}');
      return;
    }
    // We never call an agent, so there is no stream to open: one held by an agent left open would
    // keep the server from closing.
    if (request.method !== 'POST') {
      response.writeHead(405, { allow: 'POST' }).end();
      return;
    }
    const [{ Server }, { StreamableHTTPServerTransport }, types] = await Promise.all([
      import('@modelcontextprotocol/sdk/server/index.js'),
      import('@modelcontextprotocol/sdk/server/streamableHttp.js'),
      import('@modelcontextprotocol/sdk/types.js'),
    ]);
    const server = new Server(
      { name: GRANT_SERVER_NAME, version: '1' },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler(types.ListToolsRequestSchema, () => ({
      tools: toolList(spec.tools),
    }));
    server.setRequestHandler(types.CallToolRequestSchema, async (call) => {
      const params = CallToolParams.parse(call.params);
      const tool = spec.tools.find((candidate) => candidate.name === params.name);
      if (!tool) return errorResult(`Unknown tool ${params.name}`);
      const input = params.arguments ?? {};
      const output = await spec.run(tool, input, {
        // Unique across engine restarts too: an effect a call has is keyed by it.
        callId: `mcp-${newId()}`,
        tool: tool.name,
        label: toolLabel(tool, tool.name, input),
        signal: hungUp.signal,
      });
      if (!output.ok) return errorResult(output.error);
      const shot = Screenshot.safeParse(output.value);
      if (shot.success) {
        const { data, mediaType } = shot.data.screenshot;
        return { content: [{ type: 'image' as const, data, mimeType: mediaType }] };
      }
      const pages = splitPageImages(output.value);
      return {
        content: [
          { type: 'text' as const, text: JSON.stringify(pages?.rest ?? output.value) },
          ...(pages?.pageImages ?? []).flatMap(({ page, mediaType, data }) => [
            { type: 'text' as const, text: `Page ${page}:` },
            { type: 'image' as const, data, mimeType: mediaType },
          ]),
        ],
      };
    });
    // One HTTP request carries one call: closed before it is answered, the agent gave up on it.
    const hungUp = new AbortController();
    response.on('close', () => {
      if (!response.writableFinished) hungUp.abort();
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    response.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(request, response, body);
  }

  #find(authorization: string | undefined): GrantSpec | undefined {
    const presented = authorization?.match(/^Bearer (.+)$/)?.[1];
    if (!presented) return undefined;
    for (const [token, spec] of this.#grants) {
      const a = Buffer.from(token);
      const b = Buffer.from(presented);
      if (a.length === b.length && timingSafeEqual(a, b)) return spec;
    }
    return undefined;
  }
}

/** The tools as an agent sees them. */
export function toolList(tools: readonly EngineTool[]) {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: jsonSchemaOf(tool),
  }));
}

function jsonSchemaOf(tool: EngineTool): { type: 'object'; [key: string]: unknown } {
  const input = modelInput(tool);
  if ('json' in input) return input.json;
  return { ...z.toJSONSchema(input.zod, { io: 'input' }), type: 'object' };
}

function errorResult(text: string) {
  return { isError: true, content: [{ type: 'text' as const, text }] };
}
