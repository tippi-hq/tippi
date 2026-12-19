import { chmod, copyFile, mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { ToolActivity } from '@tippi/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { permissionFor, runAcpPrompt } from '../src/cli-agents/acp-run.js';
import { launchSpec } from '../src/cli-agents/cli-agents.js';
import { CodexInstall } from '../src/cli-agents/codex-install.js';
import { GRANT_SERVER_NAME, ToolGrants } from '../src/cli-agents/tool-grants.js';
import { defineTool } from '../src/tools/tool.js';
import { unsandboxed } from './sandbox-harness.js';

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

  it('streams the reply, reports tool activity and usage, with its own prompts and sandbox off', async () => {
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
      sandbox: unsandboxed,
      ownTools: true,
      mcpServers: [],
      codex: new CodexInstall(join(tmpdir(), 'tippi-codex')),
      signal: new AbortController().signal,
      onText: (delta) => deltas.push(delta),
      onActivity: (activity) => activities.push(activity),
    });
    // Text after a tool call starts its own paragraph instead of running on.
    expect(result.text).toBe('Hello from Claude\n\nRead (text: 9, images: 1)');
    expect(deltas.join('')).toBe(result.text);
    expect(result.usage).toEqual({ inputTokens: 12, outputTokens: 5 });
    expect(activities.map((activity) => [activity.label, activity.state])).toEqual([
      ['lookup', 'running'],
      ['lookup', 'done'],
    ]);
  });

  it('keeps a sentence whole when an earlier call is announced or updated again inside it', async () => {
    const result = await runAcpPrompt({
      kind: 'claude-code',
      modelId: 'haiku',
      cwd: tmpdir(),
      prompt: [{ type: 'text', text: 'Report late\n\nReply to the user’s last message.' }],
      sandbox: unsandboxed,
      ownTools: true,
      mcpServers: [],
      codex: new CodexInstall(join(tmpdir(), 'tippi-codex')),
      signal: new AbortController().signal,
      onText: () => {},
      onActivity: () => {},
    });
    expect(result.text).toMatch(/^Hello from Claude\n\nRead \(text: \d+, images: 0\) and done\.$/);
  });
});

describe('lending tools to a CLI agent', () => {
  const server = {
    type: 'http' as const,
    name: 'tippi',
    url: 'http://127.0.0.1:1/mcp',
    headers: [{ name: 'Authorization', value: 'Bearer grant' }],
  };
  const DAY_SECONDS = 24 * 60 * 60;

  it('declares our server in Codex config, so a call can wait a day for an approval', async () => {
    const launch = await launchSpec('codex', 'default', [server], async () => '/bin/codex', false);
    expect(launch.mcpServers).toEqual([]);
    expect(launch.env.CODEX_PATH).toBe('/bin/codex');
    expect(JSON.parse(launch.env.CODEX_CONFIG ?? '')).toEqual({
      mcp_servers: {
        tippi: {
          url: server.url,
          http_headers: { Authorization: 'Bearer grant' },
          tool_timeout_sec: DAY_SECONDS,
        },
      },
    });
  });

  it('hands Claude Code our server in the session, with its tool timeout raised', async () => {
    const bin = await mkdtemp(join(tmpdir(), 'tippi-bin-'));
    await copyFile(new URL('./fixtures/fake-claude.mjs', import.meta.url), join(bin, 'claude'));
    await chmod(join(bin, 'claude'), 0o755);
    const originalPath = process.env.PATH;
    process.env.PATH = [bin, originalPath].join(delimiter);
    try {
      const launch = await launchSpec(
        'claude-code',
        'haiku',
        [server],
        async () => '/bin/codex',
        false,
      );
      expect(launch.mcpServers).toEqual([server]);
      expect(launch.env.MCP_TOOL_TIMEOUT).toBe(String(DAY_SECONDS * 1000));
    } finally {
      process.env.PATH = originalPath;
    }
  });
});

describe('a CLI agent’s own tools', () => {
  it('are on, without its own prompts, only for agents allowed to run commands', async () => {
    const codex = (ownTools: boolean) =>
      launchSpec('codex', 'default', [], async () => '/bin/codex', ownTools);
    expect((await codex(true)).env.INITIAL_AGENT_MODE).toBe('agent-full-access');
    expect((await codex(false)).env.INITIAL_AGENT_MODE).toBe('read-only');
  });

  it('without them, allows only the engine’s tools, never on a title the model wrote', () => {
    const ask = (
      toolCall: Record<string, unknown>,
      ownTools = false,
      meta?: Record<string, unknown>,
    ) =>
      permissionFor(
        {
          sessionId: 's1',
          ...(meta ? { _meta: meta } : {}),
          toolCall: { toolCallId: 't1', ...toolCall },
          options: [
            { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
            { optionId: 'no', name: 'Reject', kind: 'reject_once' },
          ],
        },
        ownTools,
      );
    const allow = { outcome: 'selected', optionId: 'yes' };
    const reject = { outcome: 'selected', optionId: 'no' };
    const codex = { is_mcp_tool_approval: true };
    const ours = { kind: 'execute', rawInput: { serverName: GRANT_SERVER_NAME } };
    expect(ask(ours, false, codex)).toEqual(allow);
    expect(ask({ kind: 'execute', rawInput: { serverName: 'github' } }, false, codex)).toEqual(
      reject,
    );
    // Without Codex's mark, a server name in the input is the model's own text.
    expect(ask(ours)).toEqual(reject);
    expect(ask({ kind: 'other', title: `mcp__${GRANT_SERVER_NAME}__list_files` })).toEqual(allow);
    expect(ask({ kind: 'other', title: `${GRANT_SERVER_NAME}: list_files` })).toEqual(allow);
    expect(ask({ kind: 'execute', title: `${GRANT_SERVER_NAME}: && rm -rf src` })).toEqual(reject);
    const path = `Read /Users/ana/${GRANT_SERVER_NAME}/W1/notes.md`;
    expect(ask({ kind: 'fetch', title: path })).toEqual(reject);
    expect(ask({ kind: 'execute', title: 'rm -rf src' }, true)).toEqual(allow);
  });

  it('can read a Codex installed with npm, binary and all', async () => {
    const prefix = await mkdtemp(join(tmpdir(), 'tippi-npm-'));
    const pkg = join(prefix, 'lib', 'node_modules', '@openai', 'codex');
    await mkdir(join(pkg, 'bin'), { recursive: true });
    await writeFile(join(pkg, 'bin', 'codex.js'), '');
    const launch = await launchSpec(
      'codex',
      'default',
      [],
      async () => join(pkg, 'bin', 'codex.js'),
      false,
    );
    expect(launch.readable).toEqual([await realpath(pkg)]);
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

  it('tells a call when the agent hung up on it', async () => {
    let started: () => void = () => {};
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    let abandoned = false;
    const grant = grants.grant({
      tools: [echo],
      run: (_tool, _input, call) => {
        started();
        return new Promise((resolve) => {
          call.signal.addEventListener('abort', () => {
            abandoned = true;
            resolve({ ok: false, error: 'gone' });
          });
        });
      },
    });
    const auth = grant.server.headers[0];
    if (!auth) throw new Error('grant without a header');
    const hangUp = new AbortController();
    const request = fetch(grant.server.url, {
      method: 'POST',
      headers: {
        [auth.name]: auth.value,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'echo', arguments: { text: 'hi' } },
      }),
      signal: hangUp.signal,
    });
    await running;
    expect(abandoned).toBe(false);
    hangUp.abort();
    await expect(request).rejects.toThrow();
    await expect.poll(() => abandoned).toBe(true);
    grant.revoke();
  });

  it('refuses requests without a grant token', async () => {
    await expect(connect({})).rejects.toThrow();
  });
});
