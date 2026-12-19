import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { gitConfigFiles } from '../src/sandbox/git-config.js';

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
