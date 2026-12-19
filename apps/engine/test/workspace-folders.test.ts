import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { systemClock } from '../src/clock.js';
import { loadConfig } from '../src/config.js';
import type { Db } from '../src/db/database.js';
import { WorkspaceFiles, WorkspacePathError } from '../src/workspaces/files.js';
import { moveWorkspaces, removeOldSandbox } from '../src/workspaces/migrate.js';
import { freshDatabase } from './databases.js';

describe('workspace folders', () => {
  it('live in ~/tippi', () => {
    const config = loadConfig({ HOME: '/Users/ana' });
    expect(config.workspaces).toBe('/Users/ana/tippi');
    expect(config.home).toBe('/Users/ana/Library/Application Support/tippi');
  });

  it('move out of tippi’s data folder once, leaving a taken name where it was', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tippi-move-'));
    const tippiHome = join(dir, 'data');
    const workspaces = join(dir, 'tippi');
    for (const id of ['W1', 'W2']) {
      mkdirSync(join(tippiHome, 'workspaces', id, 'shared'), { recursive: true });
      writeFileSync(join(tippiHome, 'workspaces', id, 'shared', 'notes.md'), id);
    }
    mkdirSync(join(workspaces, 'W2'), { recursive: true });
    mkdirSync(join(tippiHome, 'sandbox', 'vm'), { recursive: true });

    await moveWorkspaces(tippiHome, workspaces);
    await removeOldSandbox(tippiHome);

    expect(readFileSync(join(workspaces, 'W1', 'shared', 'notes.md'), 'utf8')).toBe('W1');
    expect(existsSync(join(tippiHome, 'workspaces', 'W1'))).toBe(false);
    expect(existsSync(join(tippiHome, 'workspaces', 'W2', 'shared', 'notes.md'))).toBe(true);
    expect(existsSync(join(tippiHome, 'sandbox'))).toBe(false);

    // Nothing left to move: a second start changes nothing.
    await moveWorkspaces(tippiHome, workspaces);
    expect(readFileSync(join(workspaces, 'W1', 'shared', 'notes.md'), 'utf8')).toBe('W1');
  });

  it('finish a move the app quit before the old folder was removed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tippi-move-'));
    const tippiHome = join(dir, 'data');
    const workspaces = join(dir, 'tippi');
    mkdirSync(join(tippiHome, 'workspaces', 'W1'), { recursive: true });
    writeFileSync(join(tippiHome, 'workspaces', 'W1', 'notes.md'), 'kept');
    // The copy is in place, marked done; the old folder is still there.
    mkdirSync(join(workspaces, 'W1'), { recursive: true });
    writeFileSync(join(workspaces, 'W1', 'notes.md'), 'kept');
    writeFileSync(join(workspaces, 'W1', '.tippi-moved'), '');

    await moveWorkspaces(tippiHome, workspaces);

    expect(existsSync(join(tippiHome, 'workspaces'))).toBe(false);
    expect(readdirSync(join(workspaces, 'W1'))).toEqual(['notes.md']);
  });

  it('move the folders they can when one cannot move', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tippi-move-'));
    const tippiHome = join(dir, 'data');
    const workspaces = join(dir, 'tippi');
    for (const id of ['W1', 'W2'])
      mkdirSync(join(tippiHome, 'workspaces', id), { recursive: true });
    // A folder without write access cannot change its parent.
    chmodSync(join(tippiHome, 'workspaces', 'W1'), 0o500);
    try {
      await moveWorkspaces(tippiHome, workspaces);
    } finally {
      chmodSync(join(tippiHome, 'workspaces', 'W1'), 0o700);
    }
    expect(existsSync(join(tippiHome, 'workspaces', 'W1'))).toBe(true);
    expect(existsSync(join(workspaces, 'W2'))).toBe(true);
  });
});

describe('workspace files and symlinks', () => {
  let db: Db;
  let files: WorkspaceFiles;
  let outside: string;

  beforeAll(async () => {
    db = await freshDatabase('sqlite');
    const dir = mkdtempSync(join(tmpdir(), 'tippi-links-'));
    outside = join(dir, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'secret.txt'), 'secret');
    files = new WorkspaceFiles(db, systemClock, join(dir, 'workspaces'));
    mkdirSync(files.root('W1'), { recursive: true });
    // A sandboxed command can make these; the engine must not follow them out.
    symlinkSync(outside, join(files.root('W1'), 'out'));
    symlinkSync(join(outside, 'secret.txt'), join(files.root('W1'), 'secret.txt'));
    symlinkSync(join(outside, 'new.txt'), join(files.root('W1'), 'dangling.txt'));
    mkdirSync(join(files.root('W1'), 'inside'));
    symlinkSync(join(files.root('W1'), 'inside'), join(files.root('W1'), 'alias'));
  });

  afterAll(() => db.close());

  it('never reads, writes or lists through a link that leaves the workspace', async () => {
    await expect(files.read('W1', 'secret.txt')).rejects.toThrow(WorkspacePathError);
    await expect(files.read('W1', 'out/secret.txt')).rejects.toThrow(WorkspacePathError);
    await expect(files.list('W1', 'out')).rejects.toThrow(WorkspacePathError);
    await expect(files.write('t1', 'W1', 'out/new.txt', Buffer.from('x'))).rejects.toThrow(
      WorkspacePathError,
    );
    await expect(files.write('t1', 'W1', 'dangling.txt', Buffer.from('x'))).rejects.toThrow(
      WorkspacePathError,
    );
    await expect(files.remove('W1', 'out/secret.txt')).rejects.toThrow(WorkspacePathError);
    expect(existsSync(join(outside, 'new.txt'))).toBe(false);
    expect(readFileSync(join(outside, 'secret.txt'), 'utf8')).toBe('secret');
  });

  it('follows links that stay inside it', async () => {
    await files.write('t1', 'W1', 'alias/a.txt', Buffer.from('hello'));
    expect((await files.read('W1', 'inside/a.txt')).toString()).toBe('hello');
  });

  it('deletes a link, never what it points to', async () => {
    symlinkSync(join(files.root('W1'), 'inside'), join(files.root('W1'), 'doomed'));
    await files.remove('W1', 'doomed');
    expect(existsSync(join(files.root('W1'), 'doomed'))).toBe(false);
    expect(existsSync(join(files.root('W1'), 'inside', 'a.txt'))).toBe(true);
    // The link out of the workspace goes too, and what it points to stays.
    await files.remove('W1', 'out');
    expect(readFileSync(join(outside, 'secret.txt'), 'utf8')).toBe('secret');
  });

  it('keeps tippi’s own folder out of reach through a link', async () => {
    mkdirSync(join(files.root('W1'), '.tippi', 'versions'), { recursive: true });
    writeFileSync(join(files.root('W1'), '.tippi', 'versions', 'v1'), 'history');
    symlinkSync(join(files.root('W1'), '.tippi'), join(files.root('W1'), 'internal'));
    await expect(files.read('W1', 'internal/versions/v1')).rejects.toThrow(WorkspacePathError);
    await expect(files.remove('W1', 'internal/versions')).rejects.toThrow(WorkspacePathError);
    await expect(files.remove('W1', '.tippi')).rejects.toThrow(WorkspacePathError);
    await expect(files.write('t1', 'W1', 'internal/x', Buffer.from('x'))).rejects.toThrow(
      WorkspacePathError,
    );
    expect(readFileSync(join(files.root('W1'), '.tippi', 'versions', 'v1'), 'utf8')).toBe(
      'history',
    );
  });

  it('keeps a file’s permissions when it writes it', async () => {
    writeFileSync(join(files.root('W1'), 'run.sh'), 'echo old');
    chmodSync(join(files.root('W1'), 'run.sh'), 0o755);
    await files.write('t1', 'W1', 'run.sh', Buffer.from('echo new'));
    expect(statSync(join(files.root('W1'), 'run.sh')).mode & 0o777).toBe(0o755);
    expect(readdirSync(join(files.root('W1'))).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });
});
