import type { ReplyStep } from '@tippi/protocol';
import { describe, expect, it } from 'vitest';
import { countUnder, replyBlocks, stepBlocks } from '../app/composables/replyBlocks.js';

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
  it('puts each step where the text stood when it started, and runs of steps together', () => {
    const content = 'Let me look.\n\nFound it.';
    const thought: ReplyStep = { type: 'thought', id: 'th', at: 0, text: 'Hmm', startedAt: 1 };
    const blocks = replyBlocks(content, [thought, tool('a', 12), tool('b', 12)]);
    expect(
      blocks.map((block) => [block.kind, block.kind === 'text' ? block.text : block.key]),
    ).toEqual([
      ['thought', 'th'],
      ['text', 'Let me look.'],
      ['tools', 'a'],
      ['text', '\n\nFound it.'],
    ]);
    expect(blocks[2]).toMatchObject({ steps: [{ id: 'a' }, { id: 'b' }] });
  });

  it('keeps steps whose text was rewritten shorter at its end, and blank text from parting steps', () => {
    const blocks = replyBlocks('Done.', [tool('a', 5), tool('b', 40)]);
    expect(blocks.map((block) => block.kind)).toEqual(['text', 'tools']);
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
      ['tools', 'call/t1'],
    ]);
    expect(countUnder([...steps, tool('call-10/t', 0, 'call-10')], 'call')).toBe(2);
  });
});
