import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import type { Db } from '../src/db/database.js';
import { checkAddedFolder } from '../src/projects/added-folders.js';
import { ProjectFiles, ProjectPathError } from '../src/projects/files.js';
import { moveProjectFolders, removeOldFiles } from '../src/projects/migrate.js';
import { freshDatabase } from './databases.js';

describe('project folders', () => {
  it('live in ~/tippi', () => {
    const config = loadConfig({ HOME: homedir() });
    expect(config.projects).toBe(join(homedir(), 'tippi'));
  });

  it('move out of tippi’s data folder once, leaving a taken name where it was', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tippi-move-'));
    const tippiHome = join(dir, 'data');
    const projects = join(dir, 'tippi');
    for (const id of ['W1', 'W2']) {
      mkdirSync(join(tippiHome, 'workspaces', id, 'shared'), { recursive: true });
      writeFileSync(join(tippiHome, 'workspaces', id, 'shared', 'notes.md'), id);
    }
    mkdirSync(join(projects, 'W2'), { recursive: true });
    mkdirSync(join(tippiHome, 'sandbox', 'vm'), { recursive: true });
    mkdirSync(join(tippiHome, 'tools', 'codex', '0.177.4'), { recursive: true });

    await moveProjectFolders(tippiHome, projects);
    await removeOldFiles(tippiHome);

    expect(readFileSync(join(projects, 'W1', 'shared', 'notes.md'), 'utf8')).toBe('W1');
    expect(existsSync(join(tippiHome, 'workspaces', 'W1'))).toBe(false);
    expect(existsSync(join(tippiHome, 'workspaces', 'W2', 'shared', 'notes.md'))).toBe(true);
    expect(existsSync(join(tippiHome, 'sandbox'))).toBe(false);
    // Windows still uses tippi's own Codex.
    expect(existsSync(join(tippiHome, 'tools', 'codex'))).toBe(process.platform === 'win32');

    // Nothing left to move: a second start changes nothing.
    await moveProjectFolders(tippiHome, projects);
    expect(readFileSync(join(projects, 'W1', 'shared', 'notes.md'), 'utf8')).toBe('W1');
  });

  it('finish a move the app quit before the old folder was removed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tippi-move-'));
    const tippiHome = join(dir, 'data');
    const projects = join(dir, 'tippi');
    mkdirSync(join(tippiHome, 'workspaces', 'W1'), { recursive: true });
    writeFileSync(join(tippiHome, 'workspaces', 'W1', 'notes.md'), 'kept');
    // The copy is in place, marked done; the old folder is still there.
    mkdirSync(join(projects, 'W1'), { recursive: true });
    writeFileSync(join(projects, 'W1', 'notes.md'), 'kept');
    writeFileSync(join(projects, 'W1', '.tippi-moved'), '');

    await moveProjectFolders(tippiHome, projects);

    expect(existsSync(join(tippiHome, 'workspaces'))).toBe(false);
    expect(readdirSync(join(projects, 'W1'))).toEqual(['notes.md']);
  });

  // Windows folders have no such access to take away.
  it.skipIf(process.platform === 'win32')(
    'move the folders they can when one cannot move',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'tippi-move-'));
      const tippiHome = join(dir, 'data');
      const projects = join(dir, 'tippi');
      for (const id of ['W1', 'W2'])
        mkdirSync(join(tippiHome, 'workspaces', id), { recursive: true });
      // A folder without write access cannot change its parent.
      chmodSync(join(tippiHome, 'workspaces', 'W1'), 0o500);
      try {
        await moveProjectFolders(tippiHome, projects);
      } finally {
        chmodSync(join(tippiHome, 'workspaces', 'W1'), 0o700);
      }
      expect(existsSync(join(tippiHome, 'workspaces', 'W1'))).toBe(true);
      expect(existsSync(join(projects, 'W2'))).toBe(true);
    },
  );
});

describe('project files and symlinks', () => {
  let db: Db;
  let files: ProjectFiles;
  let outside: string;

  beforeAll(async () => {
    db = await freshDatabase('sqlite');
    const dir = mkdtempSync(join(tmpdir(), 'tippi-links-'));
    outside = join(dir, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'secret.txt'), 'secret');
    files = new ProjectFiles(join(dir, 'projects'));
    mkdirSync(files.root('W1'), { recursive: true });
    // A sandboxed command can make these; the engine must not follow them out.
    symlinkSync(outside, join(files.root('W1'), 'out'));
    symlinkSync(join(outside, 'secret.txt'), join(files.root('W1'), 'secret.txt'));
    symlinkSync(join(outside, 'new.txt'), join(files.root('W1'), 'dangling.txt'));
    mkdirSync(join(files.root('W1'), 'inside'));
    symlinkSync(join(files.root('W1'), 'inside'), join(files.root('W1'), 'alias'));
  });

  afterAll(() => db.close());

  it('never reads, writes or lists through a link that leaves the project', async () => {
    await expect(files.read('W1', 'secret.txt')).rejects.toThrow(ProjectPathError);
    await expect(files.read('W1', 'out/secret.txt')).rejects.toThrow(ProjectPathError);
    await expect(files.list('W1', 'out')).rejects.toThrow(ProjectPathError);
    await expect(files.write('W1', 'out/new.txt', Buffer.from('x'))).rejects.toThrow(
      ProjectPathError,
    );
    await expect(files.write('W1', 'dangling.txt', Buffer.from('x'))).rejects.toThrow(
      ProjectPathError,
    );
    await expect(files.remove('W1', 'out/secret.txt')).rejects.toThrow(ProjectPathError);
    expect(existsSync(join(outside, 'new.txt'))).toBe(false);
    expect(readFileSync(join(outside, 'secret.txt'), 'utf8')).toBe('secret');
  });

  it('lists a link to nowhere as itself', async () => {
    const entries = await files.list('W1');
    expect(entries.find((entry) => entry.name === 'dangling.txt')).toMatchObject({ kind: 'file' });
  });

  it('follows links that stay inside it', async () => {
    await files.write('W1', 'alias/a.txt', Buffer.from('hello'));
    expect((await files.read('W1', 'inside/a.txt')).toString()).toBe('hello');
  });

  it('deletes a link, never what it points to', async () => {
    symlinkSync(join(files.root('W1'), 'inside'), join(files.root('W1'), 'doomed'));
    await files.remove('W1', 'doomed');
    expect(existsSync(join(files.root('W1'), 'doomed'))).toBe(false);
    expect(existsSync(join(files.root('W1'), 'inside', 'a.txt'))).toBe(true);
    // The link out of the project goes too, and what it points to stays.
    await files.remove('W1', 'out');
    expect(readFileSync(join(outside, 'secret.txt'), 'utf8')).toBe('secret');
  });

  it('keeps tippi’s own folder out of reach through a link', async () => {
    mkdirSync(join(files.root('W1'), '.tippi', 'versions'), { recursive: true });
    writeFileSync(join(files.root('W1'), '.tippi', 'versions', 'v1'), 'history');
    symlinkSync(join(files.root('W1'), '.tippi'), join(files.root('W1'), 'internal'));
    await expect(files.read('W1', 'internal/versions/v1')).rejects.toThrow(ProjectPathError);
    await expect(files.remove('W1', 'internal/versions')).rejects.toThrow(ProjectPathError);
    await expect(files.remove('W1', '.tippi')).rejects.toThrow(ProjectPathError);
    await expect(files.write('W1', 'internal/x', Buffer.from('x'))).rejects.toThrow(
      ProjectPathError,
    );
    expect(readFileSync(join(files.root('W1'), '.tippi', 'versions', 'v1'), 'utf8')).toBe(
      'history',
    );
  });

  it('writes nothing into a .git folder, whose hooks run outside the sandbox', async () => {
    mkdirSync(join(files.root('W1'), 'repo', '.git', 'hooks'), { recursive: true });
    symlinkSync(join(files.root('W1'), 'repo', '.git'), join(files.root('W1'), 'meta'));
    for (const path of ['repo/.git/hooks/pre-commit', 'repo/.GIT/config', 'meta/config']) {
      await expect(files.write('W1', path, Buffer.from('x'))).rejects.toThrow('run git');
    }
    const added = join(files.root('W1'), 'repo');
    await expect(
      files.writeIn(added, '.git/hooks/post-checkout', Buffer.from('x')),
    ).rejects.toThrow('run git');
    expect(readdirSync(join(added, '.git', 'hooks'))).toEqual([]);
    // Nor into the hooks a repository's config names: husky's, and the ones they call.
    writeFileSync(join(added, '.git', 'config'), '[core]\n\thooksPath = .husky/_\n');
    for (const path of ['.husky/pre-commit', '.husky/_/h']) {
      await expect(files.writeIn(added, path, Buffer.from('x')), path).rejects.toThrow(
        'Git runs the files',
      );
    }
    await expect(files.write('W1', 'repo/.husky/pre-push', Buffer.from('x'))).rejects.toThrow(
      'Git runs the files',
    );
    // Reading it, and files named like it elsewhere, are fine.
    await files.write('W1', 'repo/.gitignore', Buffer.from('dist'));
    expect((await files.list('W1', 'repo/.git')).map((entry) => entry.name)).toContain('hooks');
  });

  it.skipIf(process.platform === 'win32')(
    'keeps a file’s permissions when it writes it',
    async () => {
      writeFileSync(join(files.root('W1'), 'run.sh'), 'echo old');
      chmodSync(join(files.root('W1'), 'run.sh'), 0o755);
      await files.write('W1', 'run.sh', Buffer.from('echo new'));
      expect(statSync(join(files.root('W1'), 'run.sh')).mode & 0o777).toBe(0o755);
      expect(readdirSync(join(files.root('W1'))).filter((name) => name.endsWith('.tmp'))).toEqual(
        [],
      );
    },
  );
});

describe('folders a project adds', () => {
  it('never hold what starts programs outside the sandbox, nor one macOS keeps from tippi', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'tippi-add-')));
    const home = join(dir, 'home');
    const tools = join(dir, 'opt', 'homebrew');
    const rules = {
      home,
      tippiHome: join(dir, 'data'),
      projectsRoot: join(dir, 'tippi'),
      runsFrom: async () => [join(tools, 'bin'), 'relative/bin'],
    };
    // What the user's shells and apps run from, and what holds it.
    mkdirSync(join(tools, 'bin'), { recursive: true });
    for (const folder of [tools, join(tools, 'bin')]) {
      await expect(checkAddedFolder(folder, rules), folder).rejects.toThrow('programs your shell');
    }
    for (const folder of [
      'Library/LaunchAgents',
      'Library/Application Support/Code',
      '.config/fish',
      '.oh-my-zsh',
      '.local/bin',
      // Editors' extensions and shells' plugins, under any name.
      '.vscode/extensions',
      '.zsh',
    ]) {
      mkdirSync(join(home, folder), { recursive: true });
      await expect(checkAddedFolder(join(home, folder), rules), folder).rejects.toThrow(
        'can’t be added',
      );
    }
    mkdirSync(join(home, 'code', 'site'), { recursive: true });
    expect(await checkAddedFolder('~/code/site', rules)).toBe(join(home, 'code', 'site'));

    // Where the shell's and git's settings really are, by link or by include.
    mkdirSync(join(home, 'dotfiles'));
    writeFileSync(join(home, 'dotfiles', 'zshrc'), '');
    symlinkSync(join(home, 'dotfiles', 'zshrc'), join(home, '.zshrc'));
    mkdirSync(join(home, 'settings'));
    writeFileSync(join(home, '.gitconfig'), '[include]\n  path = ~/settings/git.local\n');
    for (const folder of ['~/dotfiles', '~/settings']) {
      await expect(checkAddedFolder(folder, rules), folder).rejects.toThrow('can’t be added');
    }

    // Windows folders have no such access to take away.
    if (process.platform === 'win32') return;
    chmodSync(join(home, 'code'), 0o000);
    try {
      await expect(checkAddedFolder('~/code/site', rules)).rejects.toThrow('Privacy & Security');
    } finally {
      chmodSync(join(home, 'code'), 0o755);
    }
  });
});
