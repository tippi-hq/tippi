import { describe, expect, it } from 'vitest';
import { replayIds, whereToSignIn } from './cli-reply.js';

describe('replayIds', () => {
  it('gives a rerun’s calls the ids the first run’s had, in order', () => {
    const first = replayIds();
    const ids = [
      first('browser_click', { ref: 'e1' }),
      first('browser_click', { ref: 'e1' }),
      first('browser_click', { ref: 'e2' }),
    ];
    expect(new Set(ids).size).toBe(3);
    const rerun = replayIds();
    expect([
      rerun('browser_click', { ref: 'e1' }),
      rerun('browser_click', { ref: 'e1' }),
      rerun('browser_click', { ref: 'e2' }),
    ]).toEqual(ids);
  });
});

it('sends the user to tippi for the one sign-in it keeps itself', () => {
  expect(whereToSignIn('opencode')).toContain('Settings');
  expect(whereToSignIn('claude-code')).toContain('Terminal');
});
