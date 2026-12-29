import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { followInstall } from '../src/cli-agents/install-progress.js';

const looks = vi.hoisted(() => ({ now: 0, most: 0, all: 0 }));
vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs/promises')>()),
  // A folder so full that finding a file in it takes longer than the wait between looks.
  glob: async function* () {
    looks.all += 1;
    looks.most = Math.max(looks.most, ++looks.now);
    await delay(700);
    looks.now -= 1;
    yield* [];
  },
}));

it('looks at a download one look at a time, however long each takes', async () => {
  const download = { folder: '/', pattern: 'x', bytes: 1 };
  await followInstall(
    download,
    () => undefined,
    () => delay(2_300),
  );
  expect(looks.all).toBeGreaterThan(1);
  expect(looks.most).toBe(1);
});
