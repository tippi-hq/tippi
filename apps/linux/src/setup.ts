import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';
import { launcher, readText, run } from './gio.js';
import { APP_FOLDER } from './paths.js';

/** Sets when the computer next wakes, as root. The setup installs it. */
export const WAKE_HELPER = {
  path: '/usr/local/libexec/tippi-wake',
  get installed(): boolean {
    return GLib.file_test(this.path, GLib.FileTest.IS_EXECUTABLE);
  },
};

export type SetupStatus = 'needed' | 'done';

/** What the setup script answers when the system has no package manager it knows. */
const NO_PACKAGE_MANAGER = 20;

/** Whether agents' commands can run sandboxed: the same try as the engine's own check. */
export function sandboxWorks(): boolean {
  const probe = ['--unshare-pid', '--unshare-ipc', '--ro-bind', '/', '/', '--dev', '/dev'];
  try {
    const flags = Gio.SubprocessFlags.STDERR_SILENCE;
    const child = launcher(flags).spawnv(['bwrap', ...probe, '--proc', '/proc', 'true']);
    child.wait(null);
    return child.get_successful();
  } catch {
    // bubblewrap isn't installed.
    return false;
  }
}

/** Whether the Chrome tippi downloads can make its sandbox. Ubuntu asks for a profile first. */
function chromeAllowed(): boolean {
  const limit = readText('/proc/sys/kernel/apparmor_restrict_unprivileged_userns');
  if (limit?.trim() !== '1') return true;
  return GLib.file_test('/etc/apparmor.d/tippi-chrome', GLib.FileTest.EXISTS);
}

export function setupStatus(): SetupStatus {
  return sandboxWorks() && chromeAllowed() && WAKE_HELPER.installed ? 'done' : 'needed';
}

/**
 * The one admin prompt: installs the sandbox and the helper that wakes the computer for scheduled
 * jobs. The script goes to root as text: root can't read files inside a running AppImage.
 */
export async function setUp(): Promise<SetupStatus> {
  const script = readText(`${APP_FOLDER}/setup.sh`);
  if (script === undefined) throw new Error('The setup is missing from the app. Reinstall tippi.');
  if (!GLib.find_program_in_path('pkexec')) {
    throw new Error('Install polkit (pkexec), or install bubblewrap yourself');
  }
  const status = await run(['pkexec', '/bin/sh', '-c', script]);
  // pkexec's own answers: the prompt was closed, or the password was wrong.
  if (status === 126 || status === 127) return setupStatus();
  if (status === NO_PACKAGE_MANAGER) {
    throw new Error('Install bubblewrap with your system’s package manager, then try again');
  }
  if (status !== 0) throw new Error('The setup didn’t finish. Install bubblewrap yourself instead');
  return setupStatus();
}
