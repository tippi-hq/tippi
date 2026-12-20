import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  enclosingRepository,
  gitConfigFiles,
  globalHookFolders,
  hooksPath,
} from '../src/sandbox/git-config.js';

describe('the files a git config has git read', () => {
  it('follows includes, and finds its ignore and attributes files', async () => {
    const home = mkdtempSync(join(tmpdir(), 'tippi-gitconfig-'));
    mkdirSync(join(home, 'dotfiles'));
    writeFileSync(
      join(home, '.gitconfig'),
      [
        '[user]',
        '  name = Ana',
        '[include]',
        '  path = ~/dotfiles/git.local',
        '[includeIf "gitdir:~/work/"]',
        '  path = "work.gitconfig"',
        '[core]',
        '  excludesFile = ~/.ignore-everywhere',
        '[alias]',
        '  path = !echo not a file',
      ].join('\n'),
    );
    writeFileSync(join(home, 'dotfiles', 'git.local'), '[core]\n  attributesfile = attributes\n');
    expect((await gitConfigFiles(home)).sort()).toEqual(
      [
        join(home, 'dotfiles', 'git.local'),
        join(home, 'work.gitconfig'),
        join(home, '.ignore-everywhere'),
        join(home, 'dotfiles', 'attributes'),
      ].sort(),
    );
  });
});

describe('where git sends a repository’s hooks', () => {
  it('reads the user’s global config and its includes, then the repository’s own', async () => {
    const home = mkdtempSync(join(tmpdir(), 'tippi-hookspath-'));
    const repo = join(home, 'code', 'app');
    mkdirSync(join(repo, '.git'), { recursive: true });
    expect(await hooksPath(repo, home)).toBeUndefined();

    // Set once for every repository, relative to each one's top folder.
    writeFileSync(join(home, '.gitconfig'), '[include]\n  path = git.local\n');
    writeFileSync(join(home, 'git.local'), '[core]\n  hooksPath = .githooks # shared hooks\n');
    expect(await hooksPath(repo, home)).toBe(join(repo, '.githooks'));

    writeFileSync(join(repo, '.git', 'config'), '[core]\n  hooksPath = "~/hooks"\n');
    expect(await hooksPath(repo, home)).toBe(join(home, 'hooks'));
  });

  it('names a global hooks folder only when given by full path, and finds the repository above', async () => {
    const home = mkdtempSync(join(tmpdir(), 'tippi-hookspath-'));
    writeFileSync(join(home, '.gitconfig'), '[core]\n  hooksPath = .githooks\n');
    expect(await globalHookFolders(home)).toEqual([]);
    writeFileSync(join(home, '.gitconfig'), '[core]\n  hooksPath = ~/dev/githooks\n');
    expect(await globalHookFolders(home)).toEqual([join(home, 'dev', 'githooks')]);

    const tools = join(home, 'code', 'mono', 'tools');
    mkdirSync(join(home, 'code', 'mono', '.git'), { recursive: true });
    mkdirSync(tools, { recursive: true });
    expect(await enclosingRepository(tools)).toBe(join(home, 'code', 'mono'));
  });
});
