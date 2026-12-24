import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';
import WebKit from 'gi://WebKit?version=6.0';
import { launcher, run } from './gio.js';
import { APP_FOLDER } from './paths.js';

/** Starts the app only to see that it can: a new AppImage is asked this before it is used. */
export const SELF_TEST = '--self-test';
const SELF_TEST_SECONDS = '60';

/**
 * Puts a newer AppImage, which the engine downloaded and checked, in place of the one tippi runs
 * from. The running tippi keeps the old one open and carries on; the next start gets the new one.
 */
export async function replaceApp(file: string): Promise<void> {
  const app = ownFile();
  // Beside the old one, so that the last step is a rename: whole, or not at all.
  const next = `${app}.new`;
  try {
    await must(['cp', '--', file, next]);
    await must(['chmod', '755', next]);
    await must(['timeout', SELF_TEST_SECONDS, next, SELF_TEST]);
    // On the disk before it takes the old one's place, or a power cut could leave neither.
    await must(['sync', '--', next]);
    await must(['mv', '-fT', '--', next, app]);
  } catch (error) {
    GLib.unlink(next);
    throw error;
  }
}

/** Starts the app again once this one has ended. */
export function startAgain(args: string[]): void {
  const wait = 'while kill -0 "$1" 2>/dev/null; do sleep 0.2; done; shift; exec "$@"';
  const pid = String(new Gio.Credentials().get_unix_pid());
  launcher(Gio.SubprocessFlags.NONE).spawnv(['sh', '-c', wait, 'sh', pid, ownFile(), ...args]);
}

/** Whether what the AppImage carries works here. Throws if not. */
export function selfTest(): void {
  WebKit.get_major_version();
  const node = [`${APP_FOLDER}/engine/node`, '--version'];
  launcher(Gio.SubprocessFlags.STDOUT_SILENCE).spawnv(node).wait_check(null);
}

function ownFile(): string {
  const app = GLib.getenv('APPIMAGE');
  if (!app) throw new Error('Only the tippi AppImage can replace itself');
  return app;
}

async function must(argv: string[]): Promise<void> {
  const status = await run(argv);
  if (status !== 0) throw new Error(`${argv[0]} ended with ${status}`);
}
