import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** Opens a web page in the user's browser, on Windows. */
export async function openPage(url: string): Promise<void> {
  const system = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
  // Not `start`: a shell would read the address's `&` as the end of the command.
  await run(join(system, 'rundll32.exe'), ['url.dll,FileProtocolHandler', url], {
    timeout: 10_000,
  });
}
