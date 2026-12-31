// Starts the built engine on a fresh home and fails if it is not ready within the target.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TARGET_MS = 1500;
const home = mkdtempSync(join(tmpdir(), 'tippi-boot-'));
const started = performance.now();
const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/main.js'], {
  env: { ...process.env, TIPPI_HOME: home },
  stdio: ['ignore', 'pipe', 'inherit'],
});
child.once('exit', () => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
child.stdout.once('data', () => {
  const elapsed = Math.round(performance.now() - started);
  child.kill('SIGTERM');
  console.log(`engine ready in ${elapsed} ms (target < ${TARGET_MS} ms)`);
  process.exitCode = elapsed < TARGET_MS ? 0 : 1;
});
