import { describe, expect, it } from 'vitest';
import { savesInOrder } from '../app/composables/savesInOrder.js';

describe('savesInOrder', () => {
  it('sends one save at a time, each with the value current at its turn', async () => {
    let value = 1;
    const sent: number[] = [];
    let release = () => {};
    const save = savesInOrder({
      latest: () => value,
      send: async (current) => {
        sent.push(current);
        if (sent.length === 1) await new Promise<void>((resolve) => (release = resolve));
      },
      failed: async () => {},
    });
    const first = save();
    await new Promise((resolve) => setTimeout(resolve));
    value = 2;
    const second = save();
    value = 3;
    await new Promise((resolve) => setTimeout(resolve));
    // The second waits for the first, then sends what is current by then.
    expect(sent).toEqual([1]);
    release();
    await Promise.all([first, second]);
    expect(sent).toEqual([1, 3]);
  });

  it('hands a failed save to `failed`, and keeps saving after it', async () => {
    const failures: unknown[] = [];
    let attempts = 0;
    const save = savesInOrder({
      latest: () => 'on',
      send: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('offline');
      },
      failed: async (error) => {
        failures.push(error);
      },
    });
    await save();
    await save();
    expect(failures).toEqual([new Error('offline')]);
    expect(attempts).toBe(2);
  });
});
