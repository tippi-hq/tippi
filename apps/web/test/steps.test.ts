import type { ToolStep } from '@tippi/protocol';
import { describe, expect, it } from 'vitest';
import {
  failedCount,
  foldedSteps,
  isStepOpen,
  stepLine,
  stepState,
  stepsSummary,
} from '../app/composables/steps.js';

const step = (state: ToolStep['state']): ToolStep => ({
  type: 'tool',
  id: 'c1',
  at: 0,
  tool: 'web_fetch',
  kind: 'fetch',
  label: 'Reading hai.stanford.edu',
  state,
});

describe('step state', () => {
  it('keeps a step running while its reply streams', () => {
    expect(stepState(step('running'), true)).toBe('running');
  });

  it('shows a step left running as stopped once the reply stopped streaming', () => {
    expect(stepState(step('running'), false)).toBe('stopped');
  });

  it('keeps finished steps as they ended', () => {
    expect(stepState(step('done'), false)).toBe('done');
    expect(stepState(step('failed'), false)).toBe('failed');
  });
});

describe('a step’s line', () => {
  const line = (label: string, input: string, kind: ToolStep['kind']) =>
    stepLine({ ...step('done'), kind, label, input }, 'done');

  it('shows a command by itself, or its first line, as code', () => {
    expect(line('git status -sb', 'git status -sb', 'execute')).toEqual({
      text: 'Ran',
      code: 'git status -sb',
    });
    const long = 'cd tippi; pnpm lint && pnpm test\necho done';
    expect(line('cd tippi; pnpm lint…', long, 'execute').code).toBe('cd tippi; pnpm lint…');
  });

  it('tells the verb from what the call was given, plain or as JSON', () => {
    expect(line('Run npm test', 'npm test', 'execute')).toEqual({ text: 'Ran', code: 'npm test' });
    expect(line('Running echo "hi"', '{ "command": "echo \\"hi\\"" }', 'execute')).toEqual({
      text: 'Ran',
      code: 'echo "hi"',
    });
    expect(line('Edit src/lease.ts', 'src/lease.ts', 'edit')).toEqual({
      text: 'Edited',
      code: 'src/lease.ts',
    });
    expect(line('Reading notes.md', '{ "path": "notes.md" }', 'read')).toEqual({
      text: 'Read',
      code: 'notes.md',
    });
  });

  it('says what a running step is doing', () => {
    const running = {
      ...step('running'),
      kind: 'edit' as const,
      label: 'Edit a.ts',
      input: 'a.ts',
    };
    expect(stepLine(running, 'running').text).toBe('Editing');
  });

  it('keeps a label that only describes the call as it is', () => {
    expect(line('Run the tests', 'npm test', 'execute')).toEqual({ text: 'Run the tests' });
    expect(line('Stopping background processes', '{}', 'execute')).toEqual({
      text: 'Stopping background processes',
    });
    expect(line('Using GMAIL_SEND_EMAIL', '{}', 'other')).toEqual({
      text: 'Using GMAIL_SEND_EMAIL',
    });
    expect(stepLine(step('done'), 'done')).toEqual({ text: 'Reading hai.stanford.edu' });
  });
});

describe('an open step', () => {
  it('opens a run under a step only while it works', () => {
    expect(isStepOpen(undefined, 'running', 3)).toBe(true);
    expect(isStepOpen(undefined, 'done', 3)).toBe(false);
    expect(isStepOpen(undefined, 'running', 0)).toBe(false);
  });

  it('keeps a run the user closed closed once it finishes, and one they opened open', () => {
    expect(isStepOpen(false, 'done', 3)).toBe(false);
    expect(isStepOpen(true, 'done', 0)).toBe(true);
  });
});

describe('a folded run of steps', () => {
  const run = (
    id: string,
    state: ToolStep['state'],
    kind: ToolStep['kind'] = 'execute',
  ): ToolStep => ({
    ...step(state),
    id,
    kind,
  });
  const ids = (steps: ToolStep[]) => steps.map((each) => each.id);

  const closed = () => false;

  it('shows only the steps running now', () => {
    const steps = [run('a', 'done'), run('b', 'running'), run('c', 'running')];
    expect(ids(foldedSteps(steps, true, closed))).toEqual(['b', 'c']);
  });

  it('shows nothing once every step finished, failed ones included', () => {
    const steps = [run('a', 'done'), run('b', 'failed'), run('c', 'done')];
    expect(ids(foldedSteps(steps, true, closed))).toEqual([]);
  });

  it('shows nothing for a step cut off when the reply stopped', () => {
    expect(ids(foldedSteps([run('a', 'done'), run('b', 'running')], false, closed))).toEqual([]);
  });

  it('keeps a step the user opened in view once it finishes', () => {
    const steps = [run('a', 'done'), run('b', 'done')];
    expect(ids(foldedSteps(steps, true, (each) => each.id === 'a'))).toEqual(['a']);
  });

  it('counts the steps that failed', () => {
    expect(failedCount([run('a', 'failed'), run('b', 'done'), run('c', 'failed')])).toBe(2);
    expect(failedCount([run('a', 'running')])).toBe(0);
  });

  it('sums the run up by what its steps did', () => {
    const steps = [
      run('a', 'done', 'read'),
      run('b', 'done'),
      run('c', 'failed'),
      run('d', 'done', 'edit'),
      run('e', 'done', 'search'),
      run('f', 'done', 'other'),
    ];
    expect(stepsSummary(steps)).toBe(
      'Ran 2 commands, read 1 file, edited 1 file, searched once and used 1 tool',
    );
    expect(stepsSummary([run('a', 'done', 'fetch'), run('b', 'done', 'fetch')])).toBe(
      'Fetched 2 pages',
    );
    expect(
      stepsSummary([run('a', 'done', 'search'), run('b', 'done', 'search'), run('c', 'done')]),
    ).toBe('Ran 1 command and searched 2 times');
  });
});
