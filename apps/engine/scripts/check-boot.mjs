// Starts the built engine on a fresh home and fails if it is not ready within the target.
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TARGET_MS = 1000;
const home = mkdtempSync(join(tmpdir(), 'dotkin-boot-'));
const started = performance.now();
const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/main.js'], {
  env: { ...process.env, DOTKIN_HOME: home },
  stdio: ['ignore', 'pipe', 'inherit'],
});
child.stdout.once('data', () => {
  const elapsed = Math.round(performance.now() - started);
  child.kill('SIGTERM');
  console.log(`engine ready in ${elapsed} ms (target < ${TARGET_MS} ms)`);
  process.exitCode = elapsed < TARGET_MS ? 0 : 1;
});
