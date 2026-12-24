import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

function runProcess(name: string, args: string[]) {
  const script = join(import.meta.dirname, 'crash', name);
  const result = spawnSync(process.execPath, ['--import', 'tsx', script, ...args], {
    encoding: 'utf8',
    timeout: 20_000,
  });
  // Windows reports a killed process as one that failed.
  const killed =
    result.signal === 'SIGKILL' || (process.platform === 'win32' && result.status === 1);
  return { killed, output: result.stdout, stderr: result.stderr };
}

const runEngine = (dir: string, crashAt: string, verify: 'yes' | 'no') =>
  runProcess('engine-process.ts', [dir, crashAt, verify]);

const lines = (file: string) =>
  existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];

describe('crash recovery (TASK-11, J11)', () => {
  it('resumes from the last committed step after a hard kill, repeating nothing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tippi-crash-'));
    expect(runEngine(dir, 'after-steps', 'yes').killed).toBe(true);
    const restarted = runEngine(dir, 'after-steps', 'yes');
    expect(JSON.parse(restarted.output)).toMatchObject({ state: 'done' });
    expect(lines(join(dir, 'steps.log'))).toEqual(['a', 'b']);
    expect(lines(join(dir, 'outside-world.log'))).toHaveLength(1);
  });

  it('checks an effect whose outcome is unknown instead of repeating it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tippi-crash-'));
    expect(runEngine(dir, 'mid-effect', 'yes').killed).toBe(true);
    const restarted = runEngine(dir, 'mid-effect', 'yes');
    expect(JSON.parse(restarted.output)).toMatchObject({ state: 'done' });
    expect(lines(join(dir, 'outside-world.log'))).toHaveLength(1);
  });

  it('resumes an approved action after a kill without doing it twice (SAFE-2)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tippi-crash-'));
    expect(runProcess('approval-process.ts', [dir]).killed).toBe(true);
    expect(lines(join(dir, 'outside-world.log'))).toEqual(['sam']);
    const restarted = runProcess('approval-process.ts', [dir]);
    expect(JSON.parse(restarted.output)).toEqual({
      state: 'done',
      reply: 'Saw [{"type":"json","value":{"sentTo":"sam"}}]',
    });
    expect(lines(join(dir, 'outside-world.log'))).toEqual(['sam']);
  });

  it('escalates an unknown effect it cannot check', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tippi-crash-'));
    expect(runEngine(dir, 'mid-effect', 'no').killed).toBe(true);
    const restarted = runEngine(dir, 'mid-effect', 'no');
    expect(JSON.parse(restarted.output)).toMatchObject({
      state: 'waiting',
      waitingFor: { kind: 'user' },
    });
    expect(lines(join(dir, 'outside-world.log'))).toHaveLength(1);
  });
});
