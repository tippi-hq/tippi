import { availableParallelism } from 'node:os';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    globalSetup: ['test/run-folder.ts', 'test/postgres-setup.ts'],
    testTimeout: 15_000,
    // Vitest's default of one fewer than the cores leaves a 2-core CI runner one worker, yet
    // these tests mostly wait on the database and timers, so a second one halves the run.
    maxWorkers: Math.max(2, availableParallelism() - 1),
  },
});
