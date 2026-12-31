import { chmodSync, existsSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createRunFolder, removeFolder } from './run-folder.js';

describe('the temp folder of a test run (TP-347)', () => {
  const parent = () => mkdtempSync(join(tmpdir(), 'tippi-parent-'));

  it('is where tests put their temp files', () => {
    expect(basename(tmpdir())).toMatch(/^tippi-run-/);
  });

  it('is deleted with the read-only folders in it', () => {
    const folder = createRunFolder(parent());
    const locked = join(folder, 'project', 'locked');
    mkdirSync(locked, { recursive: true });
    writeFileSync(join(locked, 'file'), '');
    chmodSync(locked, 0o500);
    const warn = vi.spyOn(console, 'warn');
    removeFolder(folder);
    expect(existsSync(folder)).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  it('replaces what killed runs left, but not a run still going or anything else', () => {
    const system = parent();
    const killed = join(system, 'tippi-run-killed');
    const going = join(system, 'tippi-run-going');
    const other = join(system, 'someone-elses');
    for (const folder of [killed, going, other]) mkdirSync(folder);
    const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000);
    for (const folder of [killed, other]) utimesSync(folder, twoDaysAgo, twoDaysAgo);
    const folder = createRunFolder(system);
    expect(dirname(folder)).toBe(system);
    expect(existsSync(killed)).toBe(false);
    for (const kept of [going, other, folder]) expect(existsSync(kept)).toBe(true);
  });
});
