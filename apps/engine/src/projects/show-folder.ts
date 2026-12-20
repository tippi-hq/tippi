import { execFile } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** Open a folder in Finder (or the Linux file manager), on the machine the engine runs on. */
export async function showFolder(folder: string): Promise<void> {
  await mkdir(folder, { recursive: true });
  await run(process.platform === 'darwin' ? '/usr/bin/open' : 'xdg-open', [folder], {
    timeout: 10_000,
  });
}
