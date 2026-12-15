import { describe, expect, it } from 'vitest';
import { parseSteps } from './document.js';

describe('parseSteps', () => {
  it('reads numbered items as steps and marks checkpoints', () => {
    const document = [
      '# Weekly GitHub summary',
      '',
      'Keep it short. I read this on my phone.',
      '',
      '1. Collect last week’s activity',
      '   on every repo I own.',
      '2) Summarise it in five bullets.',
      '3. Checkpoint: show me the summary before it goes out.',
      '4. **Checkpoint:** one more look',
      '5. Email it to me.',
      '',
      '## Notes',
      '- Skip bots.',
    ].join('\n');
    expect(parseSteps(document)).toEqual([
      { text: 'Collect last week’s activity\non every repo I own.', checkpoint: false },
      { text: 'Summarise it in five bullets.', checkpoint: false },
      { text: 'show me the summary before it goes out.', checkpoint: true },
      { text: 'one more look', checkpoint: true },
      { text: 'Email it to me.', checkpoint: false },
    ]);
  });

  it('ends a step at a heading, a bullet or an unindented paragraph', () => {
    const document = '1. First\n## After\n2. Second\n- note\n3. Third\n\nA closing remark.';
    expect(parseSteps(document).map((step) => step.text)).toEqual(['First', 'Second', 'Third']);
  });

  it('finds no steps in prose', () => {
    expect(parseSteps('Just some notes about 2026.')).toEqual([]);
  });
});
