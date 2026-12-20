import type { ToolStep } from '@tippi/protocol';
import { describe, expect, it } from 'vitest';
import {
  failedCount,
  foldedSteps,
  isStepOpen,
  showsCommand,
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

describe('step label', () => {
  const shell = (label: string, input?: string): ToolStep => ({
    ...step('done'),
    tool: 'Bash',
    kind: 'execute',
    label,
    input,
  });

  it('shows a shell call labelled with its command as a command', () => {
    expect(showsCommand(shell('git status -sb', 'git status -sb'))).toBe(true);
  });

  it('shows the first line of a long or multi-line command as a command', () => {
    expect(
      showsCommand(shell('cd tippi; pnpm lint…', 'cd tippi; pnpm lint && pnpm test\necho done')),
    ).toBe(true);
  });

  it('keeps a label that describes the shell call as a line of text', () => {
    expect(showsCommand(shell('Running git status', '{\n  "command": "git status"\n}'))).toBe(
      false,
    );
    expect(showsCommand(shell('Run npm test', 'npm test'))).toBe(false);
    expect(showsCommand(shell('Stopping background processes', '{}'))).toBe(false);
  });

  it('keeps every other step as a line of text', () => {
    expect(showsCommand(step('done'))).toBe(false);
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
