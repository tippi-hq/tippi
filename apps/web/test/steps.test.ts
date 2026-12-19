import type { Message, ToolActivity } from '@tippi/protocol';
import { describe, expect, it } from 'vitest';
import { keepLiveSteps, stepState } from '../app/composables/steps.js';

const step = (state: ToolActivity['state']): ToolActivity => ({
  type: 'tool',
  callId: 'c1',
  tool: 'web_fetch',
  label: 'Reading hai.stanford.edu',
  state,
});

const reply = (status: Message['status'], parts: Message['parts'] = []): Message => ({
  id: 'r1',
  sessionId: 's1',
  author: 'agent',
  agentId: 'a1',
  taskId: 't1',
  replyTo: 'm1',
  content: '',
  parts,
  attachments: [],
  status,
  createdAt: 1,
  updatedAt: 1,
});

describe('step state', () => {
  it('keeps a step running while its reply streams', () => {
    expect(stepState(step('running'), 'streaming')).toBe('running');
  });

  it('shows a step left running as stopped once the reply is stopped or failed', () => {
    expect(stepState(step('running'), 'stopped')).toBe('stopped');
    expect(stepState(step('running'), 'failed')).toBe('stopped');
  });

  it('keeps finished steps as they ended', () => {
    expect(stepState(step('done'), 'stopped')).toBe('done');
    expect(stepState(step('failed'), 'stopped')).toBe('failed');
  });
});

describe('live steps', () => {
  const live = reply('streaming', [step('done'), { ...step('running'), callId: 'c2' }]);

  it('keeps the steps shown live when a streaming reply comes back stopped or failed', () => {
    expect(keepLiveSteps(reply('stopped'), live).parts).toEqual(live.parts);
    expect(keepLiveSteps(reply('failed'), live).parts).toEqual(live.parts);
  });

  it('still keeps them when the chat loads again after the stop', () => {
    const kept = keepLiveSteps(reply('stopped'), live);
    expect(keepLiveSteps(reply('stopped'), kept).parts).toEqual(live.parts);
  });

  it('takes the stored reply when it finished, has its own steps, or none were shown here', () => {
    const complete = reply('complete', [step('done')]);
    expect(keepLiveSteps(complete, live)).toBe(complete);
    const stored = reply('stopped', [step('done')]);
    expect(keepLiveSteps(stored, live)).toBe(stored);
    const opened = reply('stopped');
    expect(keepLiveSteps(opened, undefined)).toBe(opened);
    expect(keepLiveSteps(opened, reply('stopped'))).toBe(opened);
  });
});
