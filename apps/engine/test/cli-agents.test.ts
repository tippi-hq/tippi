import { chmod, copyFile, mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { nestedUnder, type StepUpdate } from '../src/agents/steps.js';
import type { AcpAgent } from '../src/cli-agents/acp-agent.js';
import { permissionFor, runAcpPrompt } from '../src/cli-agents/acp-run.js';
import { launchSpec } from '../src/cli-agents/cli-agents.js';
import { CodexInstall } from '../src/cli-agents/codex-install.js';
import { KeptAgents } from '../src/cli-agents/kept-agents.js';
import { GRANT_SERVER_NAME, ToolGrants } from '../src/cli-agents/tool-grants.js';
import { systemClock } from '../src/clock.js';
import { newId } from '../src/ids.js';
import { codingTool } from '../src/tools/coding.js';
import { defineTool } from '../src/tools/tool.js';
import { sandboxDeps, unsandboxed } from './sandbox-harness.js';

// These start a stand-in CLI that is a script, which tippi never runs on Windows.
describe.skipIf(process.platform === 'win32')('Claude Code over ACP', () => {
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

  it('streams the reply, its thoughts, plan and steps, and usage, with its own prompts and sandbox off', async () => {
    const deltas: string[] = [];
    const steps: StepUpdate[] = [];
    const result = await runAcpPrompt({
      kind: 'claude-code',
      modelId: 'haiku',
      cwd: tmpdir(),
      root: tmpdir(),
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
      onStep: (step) => steps.push(structuredClone(step)),
    });
    // Text after a tool call starts its own paragraph instead of running on.
    expect(result.text).toBe('Hello from Claude\n\nRead (text: 9, images: 1)');
    expect(deltas.join('')).toBe(result.text);
    expect(result.usage).toEqual({ inputTokens: 12, outputTokens: 5 });
    expect(steps).toEqual([
      expect.objectContaining({ type: 'thought', id: 'thought-1', text: 'Weighing it' }),
      expect.objectContaining({ type: 'thought', id: 'thought-1', endedAt: expect.any(Number) }),
      { type: 'plan', id: 'plan', entries: [{ content: 'Look it up', status: 'in_progress' }] },
      {
        type: 'tool',
        id: 't1',
        tool: 'Bash',
        kind: 'execute',
        label: 'ls notes',
        state: 'running',
        input: 'ls notes',
      },
      {
        type: 'tool',
        id: 't1',
        tool: 'Bash',
        kind: 'execute',
        label: 'ls notes',
        state: 'done',
        input: 'ls notes',
        output: 'a.txt\nb.txt',
      },
    ]);
  });

  it('keeps a sentence whole when an earlier call is announced or updated again inside it', async () => {
    const result = await runAcpPrompt({
      kind: 'claude-code',
      modelId: 'haiku',
      cwd: tmpdir(),
      root: tmpdir(),
      prompt: [{ type: 'text', text: 'Report late\n\nReply to the user’s last message.' }],
      sandbox: unsandboxed,
      ownTools: true,
      mcpServers: [],
      codex: new CodexInstall(join(tmpdir(), 'tippi-codex')),
      signal: new AbortController().signal,
      onText: () => {},
      onStep: () => {},
    });
    expect(result.text).toMatch(/^Hello from Claude\n\nRead \(text: \d+, images: 0\) and done\.$/);
  });

  /** One prompt whose Claude Code is left open, in `earlier` if that is what it would start. */
  let reused = 0;
  const leaveOpen = async (earlier?: {
    open: AcpAgent;
    lends?: string;
    ownTools?: boolean;
  }): Promise<AcpAgent> => {
    const prompt = [{ type: 'text' as const, text: 'Say hello' }];
    const { open } = await runAcpPrompt({
      kind: 'claude-code',
      modelId: 'haiku',
      cwd: tmpdir(),
      root: tmpdir(),
      prompt,
      resume: earlier && { sessionId: earlier.open.session.id, prompt },
      sandbox: unsandboxed,
      ownTools: earlier?.ownTools ?? true,
      mcpServers: [],
      keep: { open: earlier?.open, lends: earlier?.lends ?? '', onReuse: () => (reused += 1) },
      codex: new CodexInstall(join(tmpdir(), 'tippi-codex')),
      signal: new AbortController().signal,
      onText: () => {},
      onStep: () => {},
    });
    if (!open) throw new Error('It was not left open');
    return open;
  };

  it('goes on in the one left open only when it would start the same', async () => {
    const first = await leaveOpen();
    expect(await leaveOpen({ open: first })).toBe(first);
    // Under other rules it might still do what it no longer may, or not know a new tool.
    const bounded = await leaveOpen({ open: first, ownTools: false });
    expect(bounded).not.toBe(first);
    await first.exited;
    const lent = await leaveOpen({ open: bounded, ownTools: false, lends: 'send_note' });
    expect(lent).not.toBe(bounded);
    await bounded.exited;
    expect(reused).toBe(1);
    lent.close();
  });

  it('closes the longest idle when a fourth is left open, and any left idle too long', async () => {
    const grants = new ToolGrants(() => 'http://127.0.0.1:1');
    const grant = grants.grant({ tools: [], run: async () => ({ ok: true, value: 0 }) });
    const [first, second, third, fourth, fifth] = await Promise.all(
      Array.from({ length: 5 }, () => leaveOpen()),
    );
    if (!first || !second || !third || !fourth || !fifth) throw new Error('Five were started');
    const kept = new KeptAgents();
    for (const [chat, each] of Object.entries({ first, second, third, fourth })) {
      kept.keep(chat, { agent: each, grant });
    }
    await first.exited;
    expect(kept.take('first')).toBeUndefined();
    expect(kept.take('second')?.agent).toBe(second);
    for (const chat of ['third', 'fourth']) kept.close(chat);
    second.close();
    const brief = new KeptAgents(50);
    brief.keep('fifth', { agent: fifth, grant });
    await fifth.exited;
    expect(brief.take('fifth')).toBeUndefined();
  });

  it('stops Claude Code mid-run when the run is stopped', async () => {
    const stop = new AbortController();
    const steps: StepUpdate[] = [];
    const started = Date.now();
    const run = runAcpPrompt({
      kind: 'claude-code',
      modelId: 'haiku',
      cwd: tmpdir(),
      root: tmpdir(),
      prompt: [{ type: 'text', text: 'Take a while\n\nReply to the user’s last message.' }],
      sandbox: unsandboxed,
      ownTools: true,
      mcpServers: [],
      codex: new CodexInstall(join(tmpdir(), 'tippi-codex')),
      signal: stop.signal,
      onText: () => stop.abort(),
      onStep: (step) => steps.push(step),
    });
    await expect(run).resolves.toMatchObject({ stopReason: 'cancelled' });
    // It would have run its tools after a pause.
    expect(Date.now() - started).toBeLessThan(1500);
    expect(steps.filter((step) => step.type === 'tool')).toEqual([]);
  });

  it('shows the coding agent’s run, its words included, under the coding_agent call', async () => {
    const tool = codingTool({
      codex: new CodexInstall(join(tmpdir(), 'tippi-codex')),
      ...sandboxDeps(systemClock),
      subscriptions: async () => ['claude-code'],
    });
    const steps = new Map<string, StepUpdate>();
    await tool.run(
      { job: 'Say hello' },
      {
        tenantId: 'tenant',
        agentId: null,
        taskId: newId(),
        projectId: newId(),
        sessionId: null,
        callId: 'call-1',
        signal: new AbortController().signal,
        progress: nestedUnder('call-1', (step) => steps.set(step.id, structuredClone(step))),
      },
    );
    const under = { parentId: 'call-1' };
    expect([...steps.values()]).toEqual([
      expect.objectContaining({ ...under, type: 'thought', id: 'call-1/thought-1' }),
      { ...under, type: 'text', id: 'call-1/text-1', text: 'Hello from Claude' },
      expect.objectContaining({ ...under, type: 'plan', id: 'call-1/plan' }),
      expect.objectContaining({ ...under, type: 'tool', id: 'call-1/t1', state: 'done' }),
      { ...under, type: 'text', id: 'call-1/text-2', text: expect.stringMatching(/^Read \(/) },
    ]);
  });
});

/**
 * Stands in for `agy acp`: never answers at all, or, with SLOW_SESSION, opens a session after a
 * wait and then never answers the prompt.
 */
const SLOW_AGENT = `#!/usr/bin/env node
if (!process.env.SLOW_SESSION) setInterval(() => {}, 1000);
else {
  const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
  let buffered = '';
  process.stdin.on('data', (chunk) => {
    buffered += chunk;
    const lines = buffered.split('\\n');
    buffered = lines.pop();
    for (const line of lines.filter(Boolean)) {
      const { id, method } = JSON.parse(line);
      if (method === 'initialize') reply(id, { protocolVersion: 1, agentCapabilities: {} });
      if (method === 'session/new') setTimeout(() => reply(id, { sessionId: 's1' }), 500);
    }
  });
}
`;

describe.skipIf(process.platform === 'win32')('a CLI agent that is slow to start', () => {
  let originalPath: string | undefined;

  beforeAll(async () => {
    const bin = await mkdtemp(join(tmpdir(), 'tippi-bin-'));
    await writeFile(join(bin, 'agy'), SLOW_AGENT);
    await chmod(join(bin, 'agy'), 0o755);
    originalPath = process.env.PATH;
    process.env.PATH = [bin, originalPath].join(delimiter);
  });

  afterAll(() => {
    process.env.PATH = originalPath;
    delete process.env.SLOW_SESSION;
  });

  it('is stopped when its run is, before it has a session', async () => {
    await expectStoppedWithin(200);
  });

  it('is stopped when its run is stopped while its session opens', async () => {
    process.env.SLOW_SESSION = '1';
    await expectStoppedWithin(250);
  });

  async function expectStoppedWithin(stopAfterMs: number) {
    const stop = new AbortController();
    const run = runAcpPrompt({
      kind: 'antigravity',
      modelId: 'gemini',
      cwd: tmpdir(),
      root: tmpdir(),
      prompt: [{ type: 'text', text: 'Say hello' }],
      sandbox: unsandboxed,
      ownTools: false,
      mcpServers: [],
      codex: new CodexInstall(join(tmpdir(), 'tippi-codex')),
      signal: stop.signal,
      onText: () => {},
      onStep: () => {},
    });
    setTimeout(() => stop.abort(new Error('Stopped')), stopAfterMs);
    const started = Date.now();
    await expect(run).rejects.toThrow('Stopped');
    expect(Date.now() - started).toBeLessThan(5000);
  }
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

  it.skipIf(process.platform === 'win32')(
    'hands Claude Code our server in the session, with its tool timeout raised',
    async () => {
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
    },
  );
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
            projectId: null,
            sessionId: null,
            callId: 'call-1',
            signal: new AbortController().signal,
          }),
        };
      },
    });
    const auth = grant.server.headers[0];
    if (!auth) throw new Error('grant without a header');
    const client = await connect({ [auth.name]: auth.value });
    // No stream is left open: with one, the engine couldn't close its server to quit.
    const stream = await fetch(grant.server.url, { headers: { [auth.name]: auth.value } });
    expect(stream.status).toBe(405);
    const listed = await client.listTools();
    expect(listed.tools.map((tool) => tool.name)).toEqual(['echo']);
    const result = await client.callTool({ name: 'echo', arguments: { text: 'hi' } });
    expect(result.content).toEqual([{ type: 'text', text: '{"echoed":"hi"}' }]);
    expect(calls).toEqual([{ tool: 'echo', input: { text: 'hi' }, label: 'Echoing hi' }]);
    await client.close();

    grant.revoke();
    await expect(connect({ [auth.name]: auth.value })).rejects.toThrow();
    // An agent left open since then gets the next task's tools under the token it has.
    grant.lend({ tools: [{ ...echo, name: 'other' }], run: async () => ({ ok: true, value: 0 }) });
    const again = await connect({ [auth.name]: auth.value });
    expect((await again.listTools()).tools.map((tool) => tool.name)).toEqual(['other']);
    await again.close();
  });

  it('hands a screenshot over as an image', async () => {
    const shot = { screenshot: { mediaType: 'image/jpeg', data: 'AAAA' } };
    const grant = grants.grant({ tools: [echo], run: async () => ({ ok: true, value: shot }) });
    const auth = grant.server.headers[0];
    if (!auth) throw new Error('grant without a header');
    const client = await connect({ [auth.name]: auth.value });
    const result = await client.callTool({ name: 'echo', arguments: { text: 'hi' } });
    expect(result.content).toEqual([{ type: 'image', data: 'AAAA', mimeType: 'image/jpeg' }]);
    await client.close();
    grant.revoke();
  });

  it('hands scanned PDF pages over as images after the text', async () => {
    const value = {
      path: 'scan.pdf',
      pages: 2,
      pageImages: [{ page: 2, mediaType: 'image/jpeg', data: 'AAAA' }],
    };
    const grant = grants.grant({ tools: [echo], run: async () => ({ ok: true, value }) });
    const auth = grant.server.headers[0];
    if (!auth) throw new Error('grant without a header');
    const client = await connect({ [auth.name]: auth.value });
    const result = await client.callTool({ name: 'echo', arguments: { text: 'hi' } });
    expect(result.content).toEqual([
      { type: 'text', text: '{"path":"scan.pdf","pages":2}' },
      { type: 'text', text: 'Page 2:' },
      { type: 'image', data: 'AAAA', mimeType: 'image/jpeg' },
    ]);
    await client.close();
    grant.revoke();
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
