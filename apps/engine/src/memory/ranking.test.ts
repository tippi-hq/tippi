import { describe, expect, it } from 'vitest';
import { fuseRankings, searchWords } from './ranking.js';

describe('searchWords', () => {
  it('keeps distinct letters and digits only, so FTS syntax cannot leak in', () => {
    expect(searchWords('Sarah\'s "Q3" plan OR NOT* sarah -- café')).toEqual([
      'sarah',
      's',
      'q3',
      'plan',
      'or',
      'not',
      'café',
    ]);
    expect(searchWords('?!')).toEqual([]);
  });
});

describe('fuseRankings', () => {
  it('ranks an ID found by both searches above IDs found by one', () => {
    expect(
      fuseRankings([
        ['keyword-only', 'both'],
        ['vector-only', 'both'],
      ]),
    ).toEqual(['both', 'vector-only', 'keyword-only']);
  });

  it('keeps a single ranking in order', () => {
    expect(fuseRankings([['a', 'b', 'c'], []])).toEqual(['a', 'b', 'c']);
  });
});
