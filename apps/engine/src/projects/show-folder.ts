import { execFile } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** Opens a folder in the system's file manager. */
const OPEN: Partial<Record<NodeJS.Platform, string>> = {
  darwin: '/usr/bin/open',
  win32: 'explorer.exe',
};

/** Open a folder in the file manager of the machine the engine runs on. */
export async function showFolder(folder: string): Promise<void> {
  await mkdir(folder, { recursive: true });
  try {
    await run(OPEN[process.platform] ?? 'xdg-open', [folder], { timeout: 10_000 });
  } catch (error) {
    // Explorer opens the folder and exits with 1 anyway.
    const opened = error instanceof Error && 'code' in error && error.code === 1;
    if (process.platform !== 'win32' || !opened) throw error;
  }
}
