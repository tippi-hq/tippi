import { lstat, mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { newId } from '../ids.js';

const MAC = process.platform === 'darwin';
/** Called what the real shell is, since OpenCode goes by the name. */
const SHELL = MAC ? 'zsh' : 'bash';

/**
 * The shell OpenCode runs commands with. They get what tippi's own commands get: not the folders
 * below, where other tools would look for their data too, nor OpenCode's settings, which hold the
 * key to the tools lent to it.
 */
const SHELL_SCRIPT = `#!/bin/bash
unset XDG_DATA_HOME XDG_STATE_HOME \${!OPENCODE_@} \${!TIPPI_@}
exec ${MAC ? '/bin/zsh' : '/bin/bash'} "$@"
`;

/** OpenCode's folder in tippi's, apart from the user's own OpenCode. Only `data` is writable. */
export const openCodeHome = (tippiHome: string) => join(tippiHome, 'opencode');
export const openCodeData = (tippiHome: string) => join(openCodeHome(tippiHome), 'data');

/**
 * Makes OpenCode's folder, and returns what tells OpenCode to use it: for its sign-in and history,
 * and for its settings when a run doesn't take the user's.
 */
export async function prepareOpenCodeHome(tippiHome: string): Promise<Record<string, string>> {
  const home = openCodeHome(tippiHome);
  const data = openCodeData(tippiHome);
  const settings = join(home, 'settings');
  const shell = join(home, 'shell', SHELL);
  // It holds a sign-in, so no other user of this computer may look inside.
  await mkdir(data, { recursive: true, mode: 0o700 });
  if (!(await lstat(data)).isDirectory()) throw new Error(`${data} is a link, not a folder`);
  await Promise.all([settings, join(home, 'shell')].map((dir) => mkdir(dir, { recursive: true })));
  // Moved into place whole: another run may be starting a command with it right now.
  const partial = join(home, 'shell', newId());
  await writeFile(partial, SHELL_SCRIPT, { mode: 0o755 });
  await rename(partial, shell);
  return {
    OPENCODE_DB: join(data, 'opencode.db'),
    OPENCODE_CONFIG_DIR: settings,
    // Claude Code's instructions and skills are for its own runs, and out of reach here.
    OPENCODE_DISABLE_CLAUDE_CODE: '1',
    XDG_DATA_HOME: data,
    XDG_STATE_HOME: join(data, 'state'),
    TIPPI_OPENCODE_SHELL: shell,
  };
}
