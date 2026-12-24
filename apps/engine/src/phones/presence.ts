import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { log } from '../log.js';

/** Someone who reads doesn't touch the keyboard all the time. */
const ACTIVE_FOR_MS = 2 * 60_000;

/**
 * Whether the user is at this computer: its screen isn't locked, and they touched it a moment ago
 * (APP-2). A server has nobody at it. When macOS doesn't say, it is better to tell the phone.
 */
export async function isAtComputer(): Promise<boolean> {
  if (process.platform !== 'darwin') return false;
  try {
    const [root, input] = await Promise.all([
      ioreg('-n', 'Root', '-d', '1'),
      ioreg('-r', '-c', 'IOHIDSystem', '-d', '1'),
    ]);
    return isActive(root, input);
  } catch (error) {
    log.warn('phones.presence_unknown', { error: String(error) });
    return false;
  }
}

async function ioreg(...args: string[]): Promise<string> {
  const { stdout } = await promisify(execFile)('/usr/sbin/ioreg', args, { timeout: 5000 });
  return stdout;
}

/** From what `ioreg` prints about the console and the input devices. */
export function isActive(root: string, input: string): boolean {
  if (/"IOConsoleLocked" = Yes/.test(root)) return false;
  const idle = input.match(/"HIDIdleTime" = (\d+)/)?.[1];
  return idle !== undefined && Number(idle) / 1e6 < ACTIVE_FOR_MS;
}
