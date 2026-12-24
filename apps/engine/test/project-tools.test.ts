import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Db } from '../src/db/database.js';
import { Artifacts } from '../src/projects/artifacts.js';
import { ProjectFiles } from '../src/projects/files.js';
import { nextMidnight } from '../src/snapshots/cleanup.js';
import { snapshotTools } from '../src/snapshots/tools.js';
import { fileTools } from '../src/tools/files.js';
import { shellTools } from '../src/tools/shell.js';
import type { EngineTool, ToolContext } from '../src/tools/tool.js';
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
    projectId: 'W1',
    sessionId: 'S1',
    callId: 'call-1',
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
    const { sandbox, snapshots, projects } = testSandbox(clock, { db });
    const files = new ProjectFiles(projects);
    root = files.root('W1');
    const stamps = { tenant_id: 'T1', created_at: 1, updated_at: 1 };
    await db.kysely
      .insertInto('projects')
      .values({
        ...stamps,
        id: 'W1',
        name: 'Launch',
        icon: 'folder',
        instructions: '',
        models: '[]',
        is_default: 1,
        auto_archive: 0,
        auto_archive_days: 30,
      })
      .execute();
    for (const id of ['S1', 'S2']) {
      await db.kysely
        .insertInto('sessions')
        .values({ ...stamps, id, project_id: 'W1', agent_id: 'A1', title: 'Chat', seen_at: 1 })
        .execute();
    }
    tools = new Map(
      [
        ...shellTools({ sandbox, snapshots, files }),
        ...fileTools(db, files, new Artifacts(db, clock, files), snapshots),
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
      snapshots: { id: string; before: string; conversation?: true }[];
    };
    const command = 'run_command: echo draft > notes.txt && pwd';
    const ofChat = listed.snapshots.filter((snapshot) => snapshot.conversation);
    const ofProject = listed.snapshots.filter((snapshot) => !snapshot.conversation);
    expect(ofChat.map(({ before }) => before)).toEqual([command]);
    expect(ofProject.map(({ before }) => before)).toEqual([command, 'write_file: shared/plan.md']);

    // Back to before the command: the note goes from this chat, and the plan is v1 again.
    await call('restore_snapshot', { id: ofChat[0]?.id });
    expect(existsSync(join(root, 'sessions/S1/notes.txt'))).toBe(false);
    const restored = (await call('restore_snapshot', { id: ofProject[0]?.id })) as { undo: string };
    expect(readFileSync(join(root, 'shared/plan.md'), 'utf8')).toBe('v1');

    // And the restore itself can be undone.
    await call('restore_snapshot', { id: restored.undo.split(' ')[1] });
    expect(readFileSync(join(root, 'shared/plan.md'), 'utf8')).toBe('v2');
  });

  it('says a write to another chat’s folder can’t be undone, and to its own can', async () => {
    expect(await call('write_file', { path: 'sessions/S1/a.md', content: 'x' })).not.toHaveProperty(
      'notCoveredByUndo',
    );
    expect(await call('write_file', { path: 'sessions/S2/a.md', content: 'x' })).toMatchObject({
      notCoveredByUndo: ['sessions/S2/a.md'],
    });
    // Through a link, by where the file really is.
    symlinkSync(join(root, 'sessions/S1'), join(root, 'shared/mine'));
    await call('write_file', { path: 'shared/mine/a.md', content: 'y' });
    const { snapshots: listed } = (await call('list_snapshots', {})) as {
      snapshots: { id: string; before: string }[];
    };
    const linked = listed.find(({ before }) => before === 'write_file: shared/mine/a.md');
    await call('restore_snapshot', { id: linked?.id });
    expect(readFileSync(join(root, 'sessions/S1/a.md'), 'utf8')).toBe('x');
    rmSync(join(root, 'shared/mine'));
  });

  // On Windows nothing is left running: a command's own end takes it along.
  it.skipIf(process.platform === 'win32')(
    'stops what commands left running, when asked',
    async () => {
      const ran = (await call('run_command', {
        command: 'sleep 30 >/dev/null 2>&1 & echo $!',
      })) as { output: string };
      const background = Number(ran.output.trim());
      expect(() => process.kill(background, 0)).not.toThrow();
      await call('stop_background_processes', {});
      expect(() => process.kill(background, 0)).toThrow();
    },
  );

  it('reads and writes a folder the project added, by its full path, and undoes the write', async () => {
    const site = await realpath(mkdtempSync(join(tmpdir(), 'tippi-site-')));
    writeFileSync(join(site, 'index.html'), 'old');
    await db.kysely
      .insertInto('project_folders')
      .values({ id: 'F1', tenant_id: 'T1', project_id: 'W1', path: site, created_at: 1 })
      .execute();
    const page = join(site, 'index.html');
    expect(await call('read_file', { path: page })).toMatchObject({ content: 'old' });
    await call('write_file', { path: page, content: 'new' });
    expect(readFileSync(page, 'utf8')).toBe('new');
    expect(await call('list_files', { path: site })).toEqual([
      expect.objectContaining({ path: page, kind: 'file' }),
    ]);
    await expect(call('read_file', { path: '/etc/hosts' })).rejects.toThrow(site);
    await expect(call('read_file', { path: join(site, '../escape') })).rejects.toThrow();

    const listed = (await call('list_snapshots', {})) as {
      snapshots: { id: string; before: string }[];
    };
    const beforeWrite = listed.snapshots.find(
      (snapshot) => snapshot.before === `write_file: ${page}`,
    );
    await call('restore_snapshot', { id: beforeWrite?.id });
    expect(readFileSync(page, 'utf8')).toBe('old');
  });

  it('refuses a working folder outside the project', async () => {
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
