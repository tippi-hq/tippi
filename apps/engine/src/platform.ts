import { join } from 'node:path';

/** What to call the computer tippi runs on, in words for agents and the user. */
export const COMPUTER =
  process.platform === 'darwin' ? 'Mac' : process.platform === 'win32' ? 'PC' : 'computer';

/**
 * Unpacks archives. Windows has its own, named by its full path: Git's, which may come first in
 * the PATH, takes the C: of a path for a remote machine.
 */
export const TAR =
  process.platform === 'win32'
    ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
    : 'tar';
