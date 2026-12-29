import { cp, mkdir, readdir, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { log } from '../log.js';

/** In a moved folder while its old one is still being removed: the move itself is done. */
const MOVED = '.tippi-moved';

/**
 * Move project folders from tippi's data folder to `~/tippi`, where the user can find them
 * (WS-2). Runs at every start; once moved there is nothing left to do. A folder whose name is
 * already taken at the new place stays where it was.
 */
export async function moveProjectFolders(tippiHome: string, projects: string): Promise<void> {
  const old = join(tippiHome, 'workspaces');
  let names: string[];
  try {
    names = await readdir(old);
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }
  await mkdir(projects, { recursive: true });
  let left = 0;
  for (const name of names) {
    const from = join(old, name);
    const to = join(projects, name);
    if (await exists(join(to, MOVED))) {
      // A copy to another volume finished, but the app quit before the old folder went.
      await rm(from, { recursive: true, force: true });
      await rm(join(to, MOVED), { force: true });
      continue;
    }
    if (await exists(to)) {
      log.warn('projects.move_skipped', { projectId: name });
      left += 1;
      continue;
    }
    try {
      await move(from, to);
      log.info('projects.moved', { projectId: name });
    } catch (error) {
      // One folder that cannot move must not keep the engine from starting; it stays where it was.
      log.error('projects.move_failed', error, { projectId: name });
      left += 1;
    }
  }
  if (left === 0) await rmdir(old);
}

async function move(from: string, to: string): Promise<void> {
  try {
    await rename(from, to);
  } catch (error) {
    // Another volume: copy beside the target, and only a whole copy takes its name. A copy cut
    // short (the app quit) is started over.
    if (!(error instanceof Error && 'code' in error && error.code === 'EXDEV')) throw error;
    const partial = `${to}.partial`;
    await rm(partial, { recursive: true, force: true });
    await cp(from, partial, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
    await writeFile(join(partial, MOVED), '');
    await rename(partial, to);
    await rm(from, { recursive: true, force: true });
    await rm(join(to, MOVED), { force: true });
  }
}

/** Delete what older engines kept: the old sandbox's virtual machine, and tippi's own Codex. */
export async function removeOldFiles(tippiHome: string): Promise<void> {
  await rm(join(tippiHome, 'sandbox'), { recursive: true, force: true });
  // On Windows it is still the one in use.
  if (process.platform !== 'win32') {
    await rm(join(tippiHome, 'tools', 'codex'), { recursive: true, force: true });
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}
