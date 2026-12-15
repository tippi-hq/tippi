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
  return { signal: result.signal, output: result.stdout, stderr: result.stderr };
}

const runEngine = (dir: string, crashAt: string, verify: 'yes' | 'no') =>
  runProcess('engine-process.ts', [dir, crashAt, verify]);

const lines = (file: string) =>
  existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];

describe('crash recovery (TASK-11, J11)', () => {
  it('resumes from the last committed step after a hard kill, repeating nothing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dotkin-crash-'));
    expect(runEngine(dir, 'after-steps', 'yes').signal).toBe('SIGKILL');
    const restarted = runEngine(dir, 'after-steps', 'yes');
    expect(JSON.parse(restarted.output)).toMatchObject({ state: 'done' });
    expect(lines(join(dir, 'steps.log'))).toEqual(['a', 'b']);
    expect(lines(join(dir, 'outside-world.log'))).toHaveLength(1);
  });

  it('checks an effect whose outcome is unknown instead of repeating it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dotkin-crash-'));
    expect(runEngine(dir, 'mid-effect', 'yes').signal).toBe('SIGKILL');
    const restarted = runEngine(dir, 'mid-effect', 'yes');
    expect(JSON.parse(restarted.output)).toMatchObject({ state: 'done' });
    expect(lines(join(dir, 'outside-world.log'))).toHaveLength(1);
  });

  it('escalates an unknown effect it cannot check', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dotkin-crash-'));
    expect(runEngine(dir, 'mid-effect', 'no').signal).toBe('SIGKILL');
    const restarted = runEngine(dir, 'mid-effect', 'no');
    expect(JSON.parse(restarted.output)).toMatchObject({
      state: 'waiting',
      waitingFor: { kind: 'user' },
    });
    expect(lines(join(dir, 'outside-world.log'))).toHaveLength(1);
  });

  it('resumes a playbook run at the step it was on, repeating nothing (PB-2)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dotkin-crash-'));
    expect(runProcess('playbook-process.ts', [dir]).signal).toBe('SIGKILL');
    const restarted = runProcess('playbook-process.ts', [dir]);
    expect(JSON.parse(restarted.output)).toMatchObject({ state: 'done' });
    expect(JSON.parse(restarted.output).output).toContain('Did step 2.');
    expect(lines(join(dir, 'outside-world.log'))).toEqual(['step 1', 'step 2']);
    // Step 1's two model calls happened before the crash and were not made again.
    expect(lines(join(dir, 'model-calls.log'))).toEqual(['1', '1', '2', '2']);
  });
});
