import { describe, expect, it } from 'vitest';
import { pairingTrouble, qrPath } from '../app/composables/usePhones.js';

describe('qrPath', () => {
  it('draws the corner marks inside a light border four squares wide', () => {
    const { path, size } = qrPath('tippi://pair?v=1');
    const dark = new Set(path.match(/M\d+ \d+/g));
    const top = Array.from({ length: 7 }, (_, x) => dark.has(`M${x + 4} 4`));
    expect(top).toEqual(Array(7).fill(true));
    const inBorder = [...dark].filter((square) => {
      const [x = 0, y = 0] = square.slice(1).split(' ').map(Number);
      return Math.min(x, y) < 4 || Math.max(x, y) >= size - 4;
    });
    expect(inBorder).toEqual([]);
  });
});

describe('pairingTrouble', () => {
  it('speaks up only when codes stopped working', () => {
    for (const state of ['waiting', 'used', 'paired'] as const) {
      expect(pairingTrouble(state, true)).toBeUndefined();
    }
    expect(pairingTrouble('idle', true)).toContain('ended');
    expect(pairingTrouble('expired', true)).toContain('5 minutes');
    expect(pairingTrouble('lost', true)).toContain('dropped');
  });

  it('speaks of guessing only when there was a code to type', () => {
    expect(pairingTrouble('failed', true)).toContain('someone may have guessed');
    expect(pairingTrouble('failed', true)).toContain('QR code can’t be guessed');
    expect(pairingTrouble('failed', false)).toContain('someone may have seen');
    expect(pairingTrouble('failed', false)).not.toContain('guessed');
  });
});
