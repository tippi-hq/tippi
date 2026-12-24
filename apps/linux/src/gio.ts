import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';

// GJS returns a promise from an async call made without a callback, once it is told to.
Gio._promisify(Gio.DBusConnection.prototype, 'call', 'call_finish');
Gio._promisify(Gio.DataInputStream.prototype, 'read_line_async', 'read_line_finish_utf8');
Gio._promisify(Gio.Subprocess.prototype, 'wait_async', 'wait_finish');

/** The text of a file, or undefined when it can't be read. */
export function readText(path: string): string | undefined {
  try {
    const [, bytes] = GLib.file_get_contents(path);
    return new TextDecoder().decode(bytes);
  } catch {
    // Missing or unreadable is the same to every caller: there is nothing there to use.
    return undefined;
  }
}

/** Writes a file, making its folder. `mode` is set before anything is in it. */
export function writeText(path: string, text: string, mode = 0o644): void {
  GLib.mkdir_with_parents(GLib.path_get_dirname(path), 0o700);
  GLib.file_set_contents_full(
    path,
    new TextEncoder().encode(text),
    GLib.FileSetContentsFlags.CONSISTENT,
    mode,
  );
}

/** What AppRun set for tippi's own libraries. Other programs must not get it. */
const OWN_ENVIRONMENT = (GLib.getenv('TIPPI_OWN_ENV') ?? '').split(' ').filter(Boolean);

/** Starts a program with the environment tippi itself was started with, and in the home folder. */
export function launcher(flags: Gio.SubprocessFlags): Gio.SubprocessLauncher {
  const launcher = new Gio.SubprocessLauncher({ flags });
  launcher.set_cwd(GLib.get_home_dir());
  for (const name of [...OWN_ENVIRONMENT, 'TIPPI_OWN_ENV']) launcher.unsetenv(name);
  return launcher;
}

/** The same environment, for programs the desktop starts, such as the browser for a link. */
export function launchContext(): Gio.AppLaunchContext {
  const context = new Gio.AppLaunchContext();
  for (const name of [...OWN_ENVIRONMENT, 'TIPPI_OWN_ENV']) context.unsetenv(name);
  return context;
}

/** Runs a program and gives its exit status, 0 when it worked. */
export async function run(argv: string[]): Promise<number> {
  const child = launcher(Gio.SubprocessFlags.NONE).spawnv(argv);
  await child.wait_async(null);
  return child.get_if_exited() ? child.get_exit_status() : 1;
}

/** Calls a D-Bus method on the session or system bus. */
export async function callBus(
  bus: Gio.DBusConnection,
  [name, path, iface, method]: [name: string, path: string, iface: string, method: string],
  parameters?: GLib.Variant,
): Promise<GLib.Variant> {
  return bus.call(name, path, iface, method, parameters ?? null, null, 0, 10_000, null);
}
