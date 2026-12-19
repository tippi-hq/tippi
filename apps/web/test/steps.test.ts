import type { ToolStep } from '@tippi/protocol';
import { describe, expect, it } from 'vitest';
import { showsCommand, stepState } from '../app/composables/steps.js';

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
