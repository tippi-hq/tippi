import type { ToolStep } from '@tippi/protocol';
import { describe, expect, it } from 'vitest';
import { stepState } from '../app/composables/steps.js';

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
