import { chmod, copyFile, mkdtemp } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { ToolActivity } from '@tippi/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { runAcpPrompt } from '../src/cli-agents/acp-run.js';
import { CodexInstall } from '../src/cli-agents/codex-install.js';
import { ToolGrants } from '../src/cli-agents/tool-grants.js';
import { defineTool } from '../src/tools/tool.js';

describe('Claude Code over ACP', () => {
  let originalPath: string | undefined;

  beforeAll(async () => {
    const bin = await mkdtemp(join(tmpdir(), 'tippi-bin-'));
    await copyFile(new URL('./fixtures/fake-claude.mjs', import.meta.url), join(bin, 'claude'));
    await chmod(join(bin, 'claude'), 0o755);
    originalPath = process.env.PATH;
    process.env.PATH = [bin, originalPath].join(delimiter);
  });

  afterAll(() => {
    process.env.PATH = originalPath;
  });

  it('streams the reply, reports tool activity and usage, with built-in tools off', async () => {
    const deltas: string[] = [];
    const activities: ToolActivity[] = [];
    const result = await runAcpPrompt({
      kind: 'claude-code',
      modelId: 'haiku',
      cwd: tmpdir(),
      prompt: [
        { type: 'text', text: 'Say hello' },
        { type: 'image', data: 'iVBORw0K', mimeType: 'image/png' },
      ],
      mcpServers: [],
      codex: new CodexInstall(join(tmpdir(), 'tippi-codex')),
      signal: new AbortController().signal,
      onText: (delta) => deltas.push(delta),
      onActivity: (activity) => activities.push(activity),
    });
    expect(result.text).toBe('Hello from Claude (text: 9, images: 1)');
    expect(deltas.join('')).toBe(result.text);
    expect(result.usage).toEqual({ inputTokens: 12, outputTokens: 5 });
    expect(activities.map((activity) => [activity.label, activity.state])).toEqual([
      ['lookup', 'running'],
      ['lookup', 'done'],
    ]);
  });
});

describe('tool grants', () => {
  let server: Server;
  let grants: ToolGrants;
  const calls: unknown[] = [];
  const echo = defineTool({
    name: 'echo',
    group: 'web',
    description: 'Echo the text back',
    input: z.object({ text: z.string() }),
    label: ({ text }) => `Echoing ${text}`,
    run: async ({ text }) => ({ echoed: text }),
  });

  beforeAll(async () => {
    server = createServer((request, response) => {
      let raw = '';
      request.on('data', (chunk: Buffer) => {
        raw += chunk.toString('utf8');
      });
      request.on('end', () => {
        void grants.handle(request, response, raw ? JSON.parse(raw) : undefined);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    grants = new ToolGrants(() => `http://127.0.0.1:${port}`);
  });

  afterAll(() => {
    server.close();
  });

  const connect = async (headers: Record<string, string>) => {
    const client = new Client({ name: 'test', version: '1' });
    const url = new URL(
      grants.grant({ tools: [], run: async () => ({ ok: true, value: null }) }).server.url,
    );
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers } }));
    return client;
  };

  it('lends only the granted tools, and runs calls through the task', async () => {
    const grant = grants.grant({
      tools: [echo],
      run: async (tool, input, call) => {
        calls.push({ tool: tool.name, input, label: call.label });
        return {
          ok: true,
          value: await tool.run(input, {
            tenantId: 't',
            agentId: null,
            taskId: 'x',
            workspaceId: null,
            sessionId: null,
            signal: new AbortController().signal,
          }),
        };
      },
    });
    const auth = grant.server.headers[0];
    if (!auth) throw new Error('grant without a header');
    const client = await connect({ [auth.name]: auth.value });
    const listed = await client.listTools();
    expect(listed.tools.map((tool) => tool.name)).toEqual(['echo']);
    const result = await client.callTool({ name: 'echo', arguments: { text: 'hi' } });
    expect(result.content).toEqual([{ type: 'text', text: '{"echoed":"hi"}' }]);
    expect(calls).toEqual([{ tool: 'echo', input: { text: 'hi' }, label: 'Echoing hi' }]);
    await client.close();

    grant.revoke();
    await expect(connect({ [auth.name]: auth.value })).rejects.toThrow();
  });

  it('refuses requests without a grant token', async () => {
    await expect(connect({})).rejects.toThrow();
  });
});
