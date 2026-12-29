import { type ChildProcess, execFile } from 'node:child_process';
import { join } from 'node:path';
import { log } from '../log.js';

const WINDOWS = process.platform === 'win32';

/** How long a stopped command has to end before it is killed. */
export const KILL_GRACE_MS = 2000;

/**
 * How to start a process so `killGroup` reaches everything it starts. Windows has no process
 * groups: there a process's tree is stopped, and a detached one would open a console window.
 */
export const OWN_GROUP = WINDOWS ? { windowsHide: true } : { detached: true };

/** Signal every process in a group. Windows has no signals to ask with, so it ends them. */
export function killGroup(group: number, signal: NodeJS.Signals): void {
  if (WINDOWS) {
    const taskkill = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
    execFile(taskkill, ['/PID', String(group), '/T', '/F'], { windowsHide: true }, (error) => {
      // 128: gone already.
      if (error && error.code !== 128) failed(group, String(error.code));
    });
    return;
  }
  try {
    process.kill(-group, signal);
  } catch (error) {
    // Gone already is what we wanted; anything else leaves it running, so say so.
    if (code(error) !== 'ESRCH') failed(group, code(error));
  }
}

/** Asks a group to stop, and kills what is left of it a little later. */
export function stopGroup(group: number, leader: ChildProcess): void {
  killGroup(group, 'SIGTERM');
  setTimeout(() => {
    if (ours(group, leader)) killGroup(group, 'SIGKILL');
  }, KILL_GRACE_MS).unref();
}

export function running(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null;
}

/**
 * Whether a process group is still the one our command started. Once its leader has exited, a
 * process with the group's ID is someone else's: only a leader's ID becomes a group's ID.
 */
export function ours(group: number, leader: ChildProcess): boolean {
  if (running(leader)) return true;
  return !signalable(group) && signalable(-group);
}

/** Whether a process (or, negative, a process group) exists. */
function signalable(id: number): boolean {
  try {
    process.kill(id, 0);
    return true;
  } catch (error) {
    // EPERM: it exists, but belongs to someone else.
    return error instanceof Error && 'code' in error && error.code === 'EPERM';
  }
}

function failed(group: number, reason: string | undefined): void {
  log.warn('sandbox.kill_failed', { group, code: reason });
}

function code(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error ? String(error.code) : undefined;
}
