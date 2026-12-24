import { access, constants } from 'node:fs/promises';
import { delimiter, join } from 'node:path';

const GIT = process.platform === 'win32' ? 'git.exe' : 'git';
/** Why a folder on the PATH has no git tippi can run. */
const SKIPPED = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'ELOOP']);

/**
 * The git snapshots use, from the user's PATH, or undefined when there is none. On a Mac,
 * `/usr/bin/git` only stands in for the developer tools: without them it offers to install them
 * instead of running, so it is skipped (their own git comes first in the PATH when installed).
 */
export async function findGit(path: string): Promise<string | undefined> {
  for (const dir of path.split(delimiter)) {
    if (!dir || (process.platform === 'darwin' && dir === '/usr/bin')) continue;
    const candidate = join(dir, GIT);
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch (error) {
      // Not in this folder, or not one tippi can run: keep looking.
      if (!(error instanceof Error && 'code' in error && SKIPPED.has(String(error.code)))) {
        throw error;
      }
    }
  }
  return undefined;
}

/**
 * Looks for git in `path()` on first use and keeps what it finds. A miss isn't kept: the PATH
 * may have been a stand-in while the user's login shell was slow.
 */
export function gitFinder(path: () => Promise<string>): () => Promise<string | undefined> {
  let found: Promise<string | undefined> | undefined;
  return () => {
    found ??= path()
      .then(findGit)
      .then(
        (git) => {
          if (git === undefined) found = undefined;
          return git;
        },
        (error: unknown) => {
          found = undefined;
          throw error;
        },
      );
    return found;
  };
}
