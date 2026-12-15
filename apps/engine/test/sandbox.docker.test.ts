import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ServerEvent } from '@dotkin/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { systemClock } from '../src/clock.js';
import { EngineEvents } from '../src/events.js';
import { newId } from '../src/ids.js';
import { DockerProvider } from '../src/sandbox/docker-provider.js';
import { SandboxManager } from '../src/sandbox/manager.js';
import { browserTool, shellTools } from '../src/tools/sandbox.js';
import type { EngineTool, ToolContext } from '../src/tools/tool.js';

/** Runs against a real container; skipped where Docker or the dev image isn't available. */
const IMAGE = 'dotkin-base:dev';
function hasImage(): boolean {
  try {
    execFileSync('docker', ['image', 'inspect', IMAGE], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(!hasImage())('sandbox on Docker', () => {
  const workspaceId = newId();
  const root = mkdtempSync(join(tmpdir(), 'dotkin-sandbox-'));
  const events = new EngineEvents();
  const seen: ServerEvent[] = [];
  const provider = new DockerProvider();
  const sandbox = new SandboxManager({
    provider: async () => provider,
    config: { image: IMAGE, cpus: 2, memoryMiB: 1024, idleMs: 60_000 },
    events,
    clock: systemClock,
    root: () => root,
    tenantOf: async () => 'tenant',
  });
  const tools = new Map(
    [...shellTools(sandbox), browserTool(sandbox, events)].map((tool) => [tool.name, tool]),
  );
  const context: ToolContext = {
    tenantId: 'tenant',
    agentId: null,
    taskId: newId(),
    workspaceId,
    sessionId: 'S1',
    signal: new AbortController().signal,
  };
  const call = (name: string, input: unknown) => {
    const tool = tools.get(name) as EngineTool;
    return tool.run(tool.input.parse(input), context);
  };

  beforeAll(() => {
    events.subscribe(({ event }) => seen.push(event));
  });

  afterAll(async () => {
    sandbox.stopAll();
    await provider.remove(workspaceId);
  });

  it('starts on demand and runs commands in the session folder, on the workspace files', async () => {
    const result = await call('run_command', { command: 'pwd && echo hi > note.txt && id -u' });
    expect(result).toMatchObject({ exitCode: 0 });
    expect(JSON.stringify(result)).toContain('/workspace/sessions/S1');
    expect(readFileSync(join(root, 'sessions/S1/note.txt'), 'utf8')).toBe('hi\n');
    expect(seen.some((event) => event.type === 'sandbox.output' && event.data.includes('hi'))).toBe(
      true,
    );
    expect(seen.some((event) => event.type === 'sandbox.state' && event.state === 'running')).toBe(
      true,
    );
  });

  it('keeps registered services across pause and a fresh sandbox (WS-6)', async () => {
    await call('register_service', {
      name: 'web',
      command: 'python3 -m http.server 8123',
      cwd: '/workspace',
    });
    const probe = () =>
      call('run_command', {
        command:
          'for i in $(seq 30); do curl -sf localhost:8123 >/dev/null && echo up && exit 0; sleep 0.2; done; echo down',
      });
    expect(JSON.stringify(await probe())).toContain('up');

    await sandbox.pause(workspaceId);
    expect((await sandbox.status(workspaceId)).state).toBe('paused');
    expect(JSON.stringify(await probe())).toContain('up');

    await provider.remove(workspaceId);
    expect(JSON.stringify(await probe())).toContain('up');
    const spec = JSON.parse(readFileSync(join(root, '.dotkin/environment.json'), 'utf8'));
    expect(spec.services).toEqual([
      { name: 'web', command: 'python3 -m http.server 8123', cwd: '/workspace' },
    ]);
  }, 120_000);

  it('drives the sandbox browser and shows the page in the pane', async () => {
    const page = await call('browser', {
      action: 'goto',
      url: 'data:text/html,<title>T</title><h1>hello</h1>',
    });
    expect(page).toMatchObject({ title: 'T' });
    expect(await call('browser', { action: 'text' })).toMatchObject({
      text: expect.stringContaining('hello'),
    });
    const frame = seen.find((event) => event.type === 'browser.frame');
    expect(frame).toMatchObject({ title: 'T', screenshot: expect.any(String) });
  }, 120_000);
});
