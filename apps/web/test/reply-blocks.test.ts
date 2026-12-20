import type { ReplyStep } from '@tippi/protocol';
import { describe, expect, it } from 'vitest';
import {
  countUnder,
  replyBlocks,
  stepBlocks,
  waitingBetweenSteps,
} from '../app/composables/replyBlocks.js';

const tool = (id: string, at: number, parentId?: string): ReplyStep => ({
  type: 'tool',
  id,
  at,
  ...(parentId && { parentId }),
  tool: 'Bash',
  kind: 'execute',
  label: id,
  state: 'done',
});

describe('a reply in order', () => {
  it('folds the steps made after each thing said under it, in order', () => {
    const content = 'Let me look.\n\nFound it.';
    const thought: ReplyStep = { type: 'thought', id: 'th', at: 0, text: 'Hmm', startedAt: 1 };
    const blocks = replyBlocks(content, [thought, tool('a', 12), tool('b', 12)]);
    expect(
      blocks.map((block) => [block.kind, block.kind === 'text' ? block.text : block.key]),
    ).toEqual([
      ['thought', 'th'],
      ['text', 'Let me look.'],
      ['text', '\n\nFound it.'],
    ]);
    expect(blocks[1]).toMatchObject({ steps: [{ id: 'a' }, { id: 'b' }] });
    expect(blocks[2]).toMatchObject({ steps: [] });
  });

  it('keeps steps whose text was rewritten shorter under it, and blank text from parting steps', () => {
    const blocks = replyBlocks('Done.', [tool('a', 5), tool('b', 40)]);
    expect(blocks).toMatchObject([{ kind: 'text', steps: [{ id: 'a' }, { id: 'b' }] }]);
  });

  it('keeps the steps of later turns under what was said, past the thoughts between them', () => {
    const thought = (id: string, at: number): ReplyStep => ({
      type: 'thought',
      id,
      at,
      text: 'Hmm',
      startedAt: 1,
    });
    const blocks = replyBlocks('Let me look.\n\nFound it.', [
      tool('a', 12),
      thought('t2', 12),
      tool('b', 12),
      thought('t3', 12),
      tool('c', 12),
    ]);
    expect(blocks.map((block) => block.kind)).toEqual(['text', 'thought', 'thought', 'text']);
    expect(blocks[0]).toMatchObject({ steps: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] });
  });

  it('runs steps with nothing said before them together', () => {
    const blocks = replyBlocks('Found it.', [tool('a', 0), tool('b', 0)]);
    expect(blocks).toMatchObject([
      { kind: 'tools', steps: [{ id: 'a' }, { id: 'b' }] },
      { kind: 'text', text: 'Found it.', steps: [] },
    ]);
  });

  it('leaves a coding agent’s run to its call, with its words in order', () => {
    const steps: ReplyStep[] = [
      tool('call', 0),
      { type: 'text', id: 'call/text-1', at: 0, parentId: 'call', text: 'Looking.' },
      tool('call/t1', 0, 'call'),
      tool('call/t1/x', 0, 'call/t1'),
    ];
    expect(replyBlocks('', steps).map((block) => block.key)).toEqual(['call']);
    expect(stepBlocks(steps, 'call').map((block) => [block.kind, block.key])).toEqual([
      ['text', 'call/text-1'],
    ]);
    expect(stepBlocks(steps, 'call')[0]).toMatchObject({ steps: [{ id: 'call/t1' }] });
    expect(countUnder([...steps, tool('call-10/t', 0, 'call-10')], 'call')).toBe(2);
  });
});

describe('waiting between steps', () => {
  const running = (id: string, at: number): ReplyStep => ({ ...tool(id, at), state: 'running' });

  it('waits before anything came, and once every step under the last message ended', () => {
    expect(waitingBetweenSteps([])).toBe(true);
    expect(waitingBetweenSteps(replyBlocks('Looking.', [tool('a', 8)]))).toBe(true);
    expect(waitingBetweenSteps(replyBlocks('', [tool('a', 0)]))).toBe(true);
  });

  it('waits between the turns of a reasoning model, after its thought ended', () => {
    const thought: ReplyStep = {
      type: 'thought',
      id: 't2',
      at: 8,
      text: 'Hmm',
      startedAt: 1,
      endedAt: 2,
    };
    expect(
      waitingBetweenSteps(replyBlocks('Looking.', [tool('a', 8), thought, tool('b', 8)])),
    ).toBe(true);
    const thinking: ReplyStep = { ...thought, endedAt: undefined };
    expect(waitingBetweenSteps(replyBlocks('Looking.', [tool('a', 8), thinking]))).toBe(false);
  });

  it('waits after a plan written between steps', () => {
    const plan: ReplyStep = { type: 'plan', id: 'plan', at: 8, entries: [] };
    expect(waitingBetweenSteps(replyBlocks('Looking.', [tool('a', 8), plan, tool('b', 8)]))).toBe(
      true,
    );
    expect(waitingBetweenSteps(replyBlocks('Looking.', [plan]))).toBe(false);
  });

  it('looks only at the latest message’s steps', () => {
    const stuck: ReplyStep = { ...tool('a', 3), state: 'running' };
    expect(waitingBetweenSteps(replyBlocks('One.\n\nTwo.', [stuck, tool('b', 10)]))).toBe(true);
  });

  it('doesn’t wait while a step runs or text comes', () => {
    expect(waitingBetweenSteps(replyBlocks('Looking.', [running('a', 8)]))).toBe(false);
    expect(waitingBetweenSteps(replyBlocks('Looking.', []))).toBe(false);
  });
});
