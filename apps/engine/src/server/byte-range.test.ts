import { describe, expect, it } from 'vitest';
import { byteRange } from './byte-range.js';

describe('byteRange', () => {
  it('reads the ranges a player asks for, kept within the file', () => {
    expect(byteRange('bytes=0-1', 10)).toEqual({ start: 0, end: 1 });
    expect(byteRange('bytes=4-', 10)).toEqual({ start: 4, end: 9 });
    expect(byteRange('bytes=4-99', 10)).toEqual({ start: 4, end: 9 });
    expect(byteRange('bytes=-3', 10)).toEqual({ start: 7, end: 9 });
  });

  it('gives the whole file for anything else', () => {
    for (const header of [undefined, 'bytes=-', 'bytes=10-', 'bytes=0-1,4-5', 'lines=1-2']) {
      expect(byteRange(header, 10)).toBeUndefined();
    }
  });
});
