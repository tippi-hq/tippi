import { type ShellHandler, shellHandler } from './shell.js';

/** An absolute path: `/home/you`, or `C:\\Users\\you` on Windows. */
const ABSOLUTE = /^(\/|[A-Za-z]:\\)/;

const handler = () => shellHandler<null>('pickFolder');

/** The folder the user chose in the system's panel, by its full path, or undefined if they cancelled. */
export async function pickFolderWith(shell: ShellHandler<null>): Promise<string | undefined> {
  const reply = await shell.postMessage(null);
  if (reply === null || reply === undefined) return undefined;
  if (typeof reply !== 'string' || !ABSOLUTE.test(reply)) {
    throw new Error('The app sent an unexpected answer.');
  }
  return reply;
}

/**
 * Picks a folder with the system's own panel. Only the app can: a browser never tells a page a
 * folder's path, so there this is undefined and the page asks for the path instead.
 */
export function usePickFolder(): (() => Promise<string | undefined>) | undefined {
  const shell = handler();
  return shell && (() => pickFolderWith(shell));
}
