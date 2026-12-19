import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Db } from '../src/db/database.js';
import { nextMidnight } from '../src/snapshots/cleanup.js';
import { snapshotTools } from '../src/snapshots/tools.js';
import { fileTools } from '../src/tools/files.js';
import { shellTools } from '../src/tools/shell.js';
import type { EngineTool, ToolContext } from '../src/tools/tool.js';
import { WorkspaceFiles } from '../src/workspaces/files.js';
import { freshDatabase } from './databases.js';
import { testSandbox } from './sandbox-harness.js';

describe('undo through the agent’s tools (WS-11)', () => {
  let db: Db;
  let tools: Map<string, EngineTool>;
  let root: string;
  const context: ToolContext = {
    tenantId: 'T1',
    agentId: 'A1',
    taskId: 'K1',
    workspaceId: 'W1',
    sessionId: 'S1',
    signal: new AbortController().signal,
  };
  const call = async (name: string, input: unknown) => {
    const tool = tools.get(name);
    if (!tool) throw new Error(`No tool ${name}`);
    return tool.run(tool.input.parse(input), context);
  };

  beforeAll(async () => {
    db = await freshDatabase('sqlite');
    let now = 1_000;
    const clock = { now: () => (now += 1_000) };
    const { sandbox, snapshots, workspaces } = testSandbox(clock);
    const files = new WorkspaceFiles(db, clock, workspaces);
    root = files.root('W1');
    tools = new Map(
      [
        ...shellTools({ sandbox, snapshots, files }),
        ...fileTools(files, snapshots),
        ...snapshotTools(snapshots, sandbox),
      ].map((tool) => [tool.name, tool]),
    );
  });

  afterAll(() => db.close());

  it('snapshots before each change, so a command’s and a write’s effects can be undone', async () => {
    await call('write_file', { path: 'shared/plan.md', content: 'v1' });
    const ran = await call('run_command', { command: 'echo draft > notes.txt && pwd' });
    expect(ran).toMatchObject({ exitCode: 0 });
    // Commands start in the session's own folder.
    expect(existsSync(join(root, 'sessions/S1/notes.txt'))).toBe(true);
    await call('write_file', { path: 'shared/plan.md', content: 'v2' });

    const listed = (await call('list_snapshots', {})) as {
      snapshots: { id: string; before: string }[];
    };
    expect(listed.snapshots.map((snapshot) => snapshot.before)).toEqual([
      'write_file: shared/plan.md',
      'run_command: echo draft > notes.txt && pwd',
      'write_file: shared/plan.md',
    ]);

    // Back to before the command: the note goes, the plan is v1 again.
    const beforeCommand = listed.snapshots[1]?.id;
    const restored = (await call('restore_snapshot', { id: beforeCommand })) as { undo: string };
    expect(existsSync(join(root, 'sessions/S1/notes.txt'))).toBe(false);
    expect(readFileSync(join(root, 'shared/plan.md'), 'utf8')).toBe('v1');

    // And the restore itself can be undone.
    await call('restore_snapshot', { id: restored.undo.split(' ')[1] });
    expect(readFileSync(join(root, 'shared/plan.md'), 'utf8')).toBe('v2');
    expect(existsSync(join(root, 'sessions/S1/notes.txt'))).toBe(true);
  });

  it('stops what commands left running, when asked', async () => {
    const ran = (await call('run_command', {
      command: 'sleep 30 >/dev/null 2>&1 & echo $!',
    })) as { output: string };
    const background = Number(ran.output.trim());
    expect(() => process.kill(background, 0)).not.toThrow();
    await call('stop_background_processes', {});
    expect(() => process.kill(background, 0)).toThrow();
  });

  it('refuses a working folder outside the workspace', async () => {
    await expect(call('run_command', { command: 'pwd', cwd: '../W2' })).rejects.toThrow();
  });
});

describe('snapshot cleanup', () => {
  it('runs at the next local midnight', () => {
    const evening = new Date(2026, 11, 19, 22, 30).getTime();
    expect(nextMidnight(evening)).toBe(new Date(2026, 11, 20, 0, 0).getTime());
    const midnight = new Date(2026, 11, 20, 0, 0).getTime();
    expect(nextMidnight(midnight)).toBe(new Date(2026, 11, 21, 0, 0).getTime());
  });
});
