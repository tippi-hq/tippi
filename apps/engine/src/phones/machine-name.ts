import { execFile } from 'node:child_process';
import { hostname } from 'node:os';
import { promisify } from 'node:util';

/** What the user calls this computer: the name in the Mac's settings, or its network name. */
export async function machineName(): Promise<string> {
  if (process.platform === 'darwin') {
    const name = await promisify(execFile)('/usr/sbin/scutil', ['--get', 'ComputerName']).then(
      ({ stdout }) => stdout.trim(),
      // Not set on this Mac: its network name will do.
      () => '',
    );
    if (name) return name;
  }
  return hostname().replace(/\.local$/, '');
}
