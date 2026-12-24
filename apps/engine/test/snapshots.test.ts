import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { snapshotBefore } from '../src/snapshots/before.js';
import { gitFinder } from '../src/snapshots/find-git.js';
import { RETENTION_MS, Snapshots } from '../src/snapshots/snapshots.js';

const git = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return 'git';
  } catch {
    return undefined;
  }
})();

describe.skipIf(!git)('snapshots (WS-11)', () => {
  let dir: string;
  let root: string;
  let now: number;
  let snapshots: Snapshots;
  const read = (path: string) => readFileSync(join(root, path), 'utf8');
  const write = (path: string, content: string) => {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), content);
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tippi-snapshots-'));
    root = join(dir, 'project');
    now = 1_000_000;
    snapshots = new Snapshots({
      store: join(dir, 'snapshots'),
      files: async () => ({ root }),
      known: async () => true,
      folders: async () => [],
      clock: { now: () => now },
      git: async () => git,
    });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('puts changed and deleted files back, and removes files made since', async () => {
    write('notes.md', 'first');
    write('src/app.js', 'v1');
    const taken = await snapshots.take('w1', 'run_command: edit');
    if (!taken) throw new Error('no snapshot');
    write('notes.md', 'second');
    rmSync(join(root, 'src/app.js'));
    write('new.txt', 'made later');

    const result = await snapshots.restore('w1', taken.id);

    expect(read('notes.md')).toBe('first');
    expect(read('src/app.js')).toBe('v1');
    expect(existsSync(join(root, 'new.txt'))).toBe(false);
    expect(result).toMatchObject({ restored: 2, removed: 1 });
  });

  it('can undo a restore with the snapshot taken before it', async () => {
    write('a.txt', 'one');
    const first = await snapshots.take('w1', 'before');
    write('a.txt', 'two');
    const { before } = await snapshots.restore('w1', first?.id ?? '');
    expect(read('a.txt')).toBe('one');

    await snapshots.restore('w1', before ?? '');

    expect(read('a.txt')).toBe('two');
  });

  it('restores only the paths asked for', async () => {
    write('keep/a.txt', 'a1');
    write('other.txt', 'o1');
    const taken = await snapshots.take('w1', 'before');
    write('keep/a.txt', 'a2');
    write('other.txt', 'o2');

    await snapshots.restore('w1', taken?.id ?? '', ['keep']);

    expect(read('keep/a.txt')).toBe('a1');
    expect(read('other.txt')).toBe('o2');
  });

  it('keeps the files of a repository cloned into the project, under its own ignores', async () => {
    write('repo/src/main.ts', 'main v1');
    write('repo/.gitignore', 'out.log\n');
    write('repo/out.log', 'ignored');
    execFileSync('git', ['init', '-q'], { cwd: join(root, 'repo') });
    const taken = await snapshots.take('w1', 'before');
    write('repo/src/main.ts', 'main v2');
    write('repo/out.log', 'still ignored');

    await snapshots.restore('w1', taken?.id ?? '');

    expect(read('repo/src/main.ts')).toBe('main v1');
    expect(read('repo/out.log')).toBe('still ignored');
    expect(existsSync(join(root, 'repo/.git/HEAD'))).toBe(true);
  });

  it('leaves out installed packages and files over 100 MB, and says which', async () => {
    write('node_modules/pkg/index.js', 'v1');
    write('big.bin', '');
    truncateSync(join(root, 'big.bin'), 100 * 1024 * 1024 + 1);
    const taken = await snapshots.take('w1', 'before');
    write('node_modules/pkg/index.js', 'v2');

    await snapshots.restore('w1', taken?.id ?? '');

    expect(taken?.skipped).toEqual(['big.bin']);
    expect(read('node_modules/pkg/index.js')).toBe('v2');
    expect(existsSync(join(root, 'big.bin'))).toBe(true);
  });

  it('finishes setting up a store cut short, and gets past a lock a crash left', async () => {
    write('node_modules/pkg/index.js', 'v1');
    write('a.txt', 'one');
    const store = join(dir, 'snapshots', 'w1');
    // Killed after `git init`: no excludes or attributes yet, and an index lock left behind.
    execFileSync('git', ['init', '--bare', '--quiet', store]);
    rmSync(join(store, 'info'), { recursive: true, force: true });
    writeFileSync(join(store, 'snapshot-index.lock'), '');

    const taken = await snapshots.take('w1', 'after the crash');
    write('a.txt', 'two');
    write('node_modules/pkg/index.js', 'v2');
    await snapshots.restore('w1', taken?.id ?? '');

    expect(read('a.txt')).toBe('one');
    expect(read('node_modules/pkg/index.js')).toBe('v2');
  });

  it('over the cap, drops the oldest snapshots, never the newest or the one asked for', async () => {
    const small = new Snapshots({
      store: join(dir, 'capped'),
      files: async () => ({ root }),
      known: async () => true,
      folders: async () => [],
      clock: { now: () => now },
      git: async () => git,
      maxStoreBytes: 150_000,
    });
    const ids: string[] = [];
    // Five: after a trim, the next comes at twice the cap, which the fifth is well past.
    for (let index = 0; index < 5; index += 1) {
      write('data.bin', randomBytes(60_000).toString('hex'));
      ids.push((await small.take('w1', `take ${index}`, ids[0]))?.id ?? '');
    }
    const left = (await small.list('w1')).map((snapshot) => snapshot.id);
    expect(left).toContain(ids[0]);
    expect(left).toContain(ids[4]);
    expect(left.length).toBeLessThan(5);
    // Their space is freed by the nightly cleanup, not before a command.
    await small.prune('w1');
    expect(await small.size('w1')).toBeLessThanOrEqual(150_000);
  });

  it('removes a file renamed since, and keeps one too big for the snapshot', async () => {
    write('src/old.ts', 'code');
    write('big.bin', '');
    truncateSync(join(root, 'big.bin'), 100 * 1024 * 1024 + 1);
    const taken = await snapshots.take('w1', 'before');
    execFileSync('mv', [join(root, 'src/old.ts'), join(root, 'src/new.ts')]);

    await snapshots.restore('w1', taken?.id ?? '');

    expect(read('src/old.ts')).toBe('code');
    expect(existsSync(join(root, 'src/new.ts'))).toBe(false);
    expect(existsSync(join(root, 'big.bin'))).toBe(true);
  });

  it('never touches tippi’s own files, whatever the project’s .gitignore says', async () => {
    write('a.txt', 'one');
    const taken = await snapshots.take('w1', 'before');
    write('.gitignore', '!/.tippi/\n!node_modules/\n');
    write('.tippi/versions/v2', 'a later artifact version');
    write('node_modules/pkg/index.js', 'installed');

    await snapshots.restore('w1', taken?.id ?? '');

    expect(read('.tippi/versions/v2')).toBe('a later artifact version');
    expect(read('node_modules/pkg/index.js')).toBe('installed');
  });

  it('adds no snapshot when nothing changed', async () => {
    write('a.txt', 'same');
    const first = await snapshots.take('w1', 'one');
    const second = await snapshots.take('w1', 'two');

    expect(second?.id).toBe(first?.id);
    expect(await snapshots.list('w1')).toHaveLength(1);
  });

  it('never writes outside the project through a symlink made after the snapshot', async () => {
    write('dir/secret.txt', 'snapshot');
    const taken = await snapshots.take('w1', 'before');
    const outside = join(dir, 'outside');
    mkdirSync(outside);
    rmSync(join(root, 'dir'), { recursive: true });
    symlinkSync(outside, join(root, 'dir'));

    await snapshots.restore('w1', taken?.id ?? '').catch(() => undefined);

    expect(existsSync(join(outside, 'secret.txt'))).toBe(false);
  });

  it('keeps a file the snapshot left out, even once it would no longer be', async () => {
    write('.gitignore', '.env\n');
    write('.env', 'SECRET=1');
    now = Date.now() + 1;
    const taken = await snapshots.take('w1', 'before');
    write('.gitignore', '');
    await snapshots.restore('w1', taken?.id ?? '');
    expect(read('.env')).toBe('SECRET=1');
  });

  it('puts files back byte for byte, whatever the project’s .gitattributes says', async () => {
    write('.gitattributes', '*.sh text eol=lf\n* ident\n');
    write('build.sh', 'echo one\r\n# $Id$\r\n');
    const taken = await snapshots.take('w1', 'before');
    write('build.sh', 'changed');
    await snapshots.restore('w1', taken?.id ?? '');
    expect(read('build.sh')).toBe('echo one\r\n# $Id$\r\n');
  });

  it('counts storage across projects, past stray files in the store folder', async () => {
    write('a.txt', randomBytes(3_000).toString('hex'));
    await snapshots.take('w1', 'before');
    writeFileSync(join(dir, 'snapshots', '.DS_Store'), 'Finder was here');
    expect(await snapshots.totalSize()).toBeGreaterThan(0);
  });

  it('deletes snapshots after 14 days and then the whole store', async () => {
    write('a.txt', 'one');
    await snapshots.take('w1', 'old');
    now += RETENTION_MS - 1;
    write('a.txt', 'two');
    await snapshots.take('w1', 'newer');

    now += 2;
    await snapshots.pruneAll();
    expect((await snapshots.list('w1')).map((each) => each.label)).toEqual(['newer']);

    now += RETENTION_MS;
    await snapshots.pruneAll();
    expect(existsSync(join(dir, 'snapshots', 'w1'))).toBe(false);
    expect(read('a.txt')).toBe('two');
  });

  it('still cleans up the snapshots of a project folder the user deleted', async () => {
    write('a.txt', 'one');
    await snapshots.take('w1', 'before');
    rmSync(root, { recursive: true, force: true });
    now += RETENTION_MS + 1;

    await snapshots.prune('w1');

    expect(existsSync(join(dir, 'snapshots', 'w1'))).toBe(false);
  });

  it('keeps the snapshots of a folder that is only out of reach, and drops those tippi forgot', async () => {
    let reachable = true;
    let known = true;
    const added = new Snapshots({
      store: join(dir, 'snapshots'),
      files: async () => (reachable ? { root } : undefined),
      known: async () => known,
      folders: async () => [],
      clock: { now: () => now },
      git: async () => git,
    });
    write('a.txt', 'one');
    await added.take('f1', 'before');

    reachable = false;
    await added.prune('f1');
    expect(existsSync(join(dir, 'snapshots', 'f1'))).toBe(true);

    known = false;
    await added.prune('f1');
    expect(existsSync(join(dir, 'snapshots', 'f1'))).toBe(false);
  });

  it('leaves out an added folder too big to keep, telling the agent, and keeps the rest', async () => {
    const big = join(dir, 'code');
    mkdirSync(big);
    writeFileSync(join(big, 'data.bin'), randomBytes(200_000));
    const capped = new Snapshots({
      store: join(dir, 'snapshots'),
      files: async (key) => ({ root: key === 'f1' ? big : root }),
      known: async () => true,
      folders: async () => [{ id: 'f1', path: big }],
      clock: { now: () => now },
      git: async () => git,
      maxStoreBytes: 150_000,
    });
    write('a.txt', 'one');

    expect(await capped.takeProject('w1', null, 'run_command: ls')).toEqual([big]);
    expect(await capped.list('w1')).toHaveLength(1);
    expect(await capped.list('f1')).toEqual([]);
    expect(
      await snapshotBefore(capped, { projectId: 'w1', sessionId: null }, 'write_file', 'f1'),
    ).toEqual({
      notCoveredByUndo: [big],
    });
  });

  it('still restores a folder grown too big to keep, and keeps added folders of a big project', async () => {
    const small = join(dir, 'site');
    mkdirSync(small);
    writeFileSync(join(small, 'index.html'), 'v1');
    const capped = new Snapshots({
      store: join(dir, 'snapshots'),
      files: async (key) => ({ root: key === 'f1' ? small : root }),
      known: async () => true,
      folders: async () => [{ id: 'f1', path: small }],
      clock: { now: () => now },
      git: async () => git,
      maxStoreBytes: 150_000,
    });
    write('a.txt', 'one');
    const taken = await capped.take('w1', 'before');
    write('download.bin', randomBytes(200_000).toString('hex'));

    // Undo is for exactly this: the restore goes ahead, only without a snapshot of its own.
    expect(await capped.restore('w1', taken?.id ?? '')).toMatchObject({ before: undefined });
    expect(existsSync(join(root, 'download.bin'))).toBe(false);

    write('download.bin', randomBytes(200_000).toString('hex'));
    expect(await capped.takeProject('w1', null, 'run_command: ls')).toEqual([root]);
    expect(await capped.list('f1')).toHaveLength(1);
  });

  it('keeps the added folders when the project’s own store fails, and says what it couldn’t keep', async () => {
    const site = join(dir, 'site');
    mkdirSync(site);
    writeFileSync(join(site, 'index.html'), 'v1');
    // Not a folder: git can't keep it.
    const broken = join(dir, 'not-a-folder');
    writeFileSync(broken, '');
    const failing = new Snapshots({
      store: join(dir, 'snapshots'),
      files: async (key) => ({ root: key === 'f1' ? site : broken }),
      known: async () => true,
      folders: async () => [{ id: 'f1', path: site }],
      clock: { now: () => now },
      git: async () => git,
    });

    expect(await failing.takeProject('w1', null, 'run_command: ls')).toEqual([broken]);
    expect(await failing.list('f1')).toHaveLength(1);
  });

  describe('with chats', () => {
    let perChat: Snapshots;
    beforeEach(() => {
      perChat = new Snapshots({
        store: join(dir, 'snapshots'),
        files: async (key) =>
          key === 'w1' ? { root, except: 'sessions' } : { root, only: `sessions/${key}` },
        known: async () => true,
        folders: async () => [],
        clock: { now: () => ++now },
        git: async () => git,
        maxStoreBytes: 150_000,
      });
    });

    it('keeps a chat’s folder and the shared files, each on its own, and no other chat’s', async () => {
      write('shared/plan.md', 'v1');
      write('sessions/s1/notes.md', 'v1');
      write('sessions/s2/notes.md', 'v1');
      await perChat.takeProject('w1', 's1', 'run_command: build');
      write('shared/plan.md', 'v2');
      write('sessions/s1/notes.md', 'v2');
      write('sessions/s1/made.md', 'new');
      write('sessions/s2/notes.md', 'v2');

      const listed = await perChat.listProject('w1', 's1');
      // Taken side by side, in either order.
      expect(listed).toHaveLength(2);
      expect(listed).toEqual(
        expect.arrayContaining(
          [true, false].map((ofChat) =>
            expect.objectContaining({ label: 'run_command: build', ofChat }),
          ),
        ),
      );
      const id = (ofChat: boolean) => listed.find((each) => each.ofChat === ofChat)?.id ?? '';
      await perChat.restoreProject('w1', 's1', id(true));
      expect(read('sessions/s1/notes.md')).toBe('v1');
      expect(existsSync(join(root, 'sessions/s1/made.md'))).toBe(false);
      expect(read('shared/plan.md')).toBe('v2');

      await perChat.restoreProject('w1', 's1', id(false));
      expect(read('shared/plan.md')).toBe('v1');
      // Never another chat's, nor what this one's own restore put back.
      expect(read('sessions/s2/notes.md')).toBe('v2');
      expect(read('sessions/s1/notes.md')).toBe('v1');
      expect(await perChat.listProject('w1', 's2')).toEqual(
        expect.not.arrayContaining([expect.objectContaining({ ofChat: true })]),
      );
    });

    it('leaves out what the project ignores, in a chat that is a repository too', async () => {
      write('.gitignore', 'dist/\n');
      for (const chat of ['s1', 's2']) {
        write(`sessions/${chat}/notes.md`, 'v1');
        write(`sessions/${chat}/mine.log`, 'v1');
      }
      write('sessions/s1/dist/app.js', 'v1');
      write('sessions/s2/.gitignore', '*.log\n');
      execFileSync('git', ['init', '--quiet', join(root, 'sessions/s2')]);
      for (const chat of ['s1', 's2']) {
        const taken = await perChat.take(chat, 'run_command: build');
        write(`sessions/${chat}/notes.md`, 'v2');
        write(`sessions/${chat}/mine.log`, 'v2');
        write(`sessions/${chat}/dist/app.js`, 'v2');
        await perChat.restoreProject('w1', chat, taken?.id ?? '');
        expect(read(`sessions/${chat}/notes.md`)).toBe('v1');
      }
      expect(read('sessions/s1/dist/app.js')).toBe('v2');
      expect(read('sessions/s1/mine.log')).toBe('v1');
      expect(read('sessions/s2/mine.log')).toBe('v2');
    });

    it('keeps a chat inside a repository of all chats', async () => {
      write('sessions/s1/notes.md', 'v1');
      write('sessions/s2/notes.md', 'v1');
      execFileSync('git', ['init', '--quiet', join(root, 'sessions')]);
      const taken = await perChat.take('s1', 'run_command: build');
      write('sessions/s1/notes.md', 'v2');
      write('sessions/s2/notes.md', 'v2');

      await perChat.restoreProject('w1', 's1', taken?.id ?? '');
      expect(read('sessions/s1/notes.md')).toBe('v1');
      expect(read('sessions/s2/notes.md')).toBe('v2');
    });

    it('still keeps a chat when another chat’s folder is too big to', async () => {
      write('sessions/huge/data.bin', randomBytes(200_000).toString('hex'));
      write('sessions/s1/notes.md', 'v1');

      expect(await perChat.takeProject('w1', 's1', 'run_command: ls')).toEqual([]);
      expect(await perChat.takeProject('w1', 'huge', 'run_command: ls')).toEqual([
        join(root, 'sessions/huge'),
      ]);
      expect(await perChat.list('s1')).toHaveLength(1);
    });

    it('puts back only this chat’s files from a snapshot made before chats had their own', async () => {
      write('shared/plan.md', 'v1');
      write('sessions/s1/notes.md', 'v1');
      write('sessions/s2/notes.md', 'v1');
      const old = await snapshots.take('w1', 'run_command: build');
      for (const path of ['shared/plan.md', 'sessions/s1/notes.md', 'sessions/s2/notes.md']) {
        write(path, 'v2');
      }
      write('sessions/s1/made.md', 'new');
      write('sessions/s2/made.md', 'new');

      const { before } = await perChat.restoreProject('w1', 's1', old?.id ?? '');
      expect(read('shared/plan.md')).toBe('v1');
      expect(read('sessions/s1/notes.md')).toBe('v1');
      expect(read('sessions/s2/notes.md')).toBe('v2');
      expect(existsSync(join(root, 'sessions/s1/made.md'))).toBe(false);
      expect(read('sessions/s2/made.md')).toBe('new');
      // What the restore wrote over in the chat can come back too.
      for (const undo of before) await perChat.restoreProject('w1', 's1', undo);
      expect(read('shared/plan.md')).toBe('v2');
      expect(read('sessions/s1/notes.md')).toBe('v2');
    });

    it('tells a snapshot made before from one of the same shared files made since', async () => {
      write('shared/plan.md', 'v1');
      const old = await snapshots.take('w1', 'run_command: build');
      const shared = await perChat.take('w1', 'run_command: build');
      write('sessions/s1/made.md', 'new');

      await perChat.restoreProject('w1', 's1', shared?.id ?? '');
      expect(read('sessions/s1/made.md')).toBe('new');
      // The old one was of the whole project, in which this chat had no files yet.
      await perChat.restoreProject('w1', 's1', old?.id ?? '');
      expect(existsSync(join(root, 'sessions/s1/made.md'))).toBe(false);
    });
  });

  it('takes none without git', async () => {
    const without = new Snapshots({
      store: join(dir, 'snapshots'),
      files: async () => ({ root }),
      known: async () => true,
      folders: async () => [],
      clock: { now: () => now },
      git: async () => undefined,
    });
    write('a.txt', 'x');

    expect(await without.take('w1', 'x')).toBeUndefined();
    expect(await without.list('w1')).toEqual([]);
  });
});

describe('finding git for snapshots', () => {
  it('looks again after a PATH without git, and keeps git once found', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'tippi-git-'));
    const git = join(folder, process.platform === 'win32' ? 'git.exe' : 'git');
    writeFileSync(git, '#!/bin/sh\n', { mode: 0o755 });
    // The login shell was slow at first, so the PATH was a stand-in without the user's git.
    const paths = ['/nowhere', folder, '/nowhere'];
    let asked = 0;
    const find = gitFinder(async () => paths[asked++] ?? '/nowhere');
    expect(await find()).toBeUndefined();
    expect(await find()).toBe(git);
    expect(await find()).toBe(git);
    expect(asked).toBe(2);
    rmSync(folder, { recursive: true });
  });
});
