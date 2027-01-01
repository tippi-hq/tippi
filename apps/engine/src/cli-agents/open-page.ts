import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { cliEnv } from './cli-agents.js';

const run = promisify(execFile);

/** Opens a web page in the user's browser. */
export async function openPage(url: string): Promise<void> {
  if (process.platform === 'win32') {
    const system = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
    // Not `start`: a shell would read the address's `&` as the end of the command.
    await run(join(system, 'rundll32.exe'), ['url.dll,FileProtocolHandler', url], {
      timeout: 10_000,
    });
    return;
  }
  const command = process.platform === 'darwin' ? '/usr/bin/open' : 'xdg-open';
  // Not waited for: on Linux it can be the browser itself, which runs until the user closes it.
  const opener = spawn(command, [url], { env: cliEnv(), stdio: 'ignore', detached: true });
  await once(opener, 'spawn');
  opener.unref();
}
