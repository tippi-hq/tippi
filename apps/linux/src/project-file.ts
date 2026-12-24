import Gdk from 'gi://Gdk?version=4.0';
import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';
import { opensInViewer } from './file-types.js';
import { callBus, launchContext } from './gio.js';
import { PROJECTS_FOLDER } from './paths.js';

const PROPERTIES = 'standard::type,standard::content-type,access::can-execute';

/**
 * A project file by its path, for the files, chat attachments and artifacts the page lists.
 * The engine answers with a file's real path, so a path with a link or `..` in it, outside the
 * projects folder, or naming a folder isn't what it located.
 */
export function projectFile(path: string, folder = PROJECTS_FOLDER): Gio.File {
  const refuse = () => new Error('That isn’t a project file tippi can open.');
  const root = realPath(folder);
  if (root === undefined || realPath(path) !== path || !path.startsWith(`${root}/`)) throw refuse();
  const file = Gio.File.new_for_path(path);
  const type = file.query_file_type(Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
  if (type !== Gio.FileType.REGULAR) throw refuse();
  return file;
}

/**
 * Opens a file in the app for its type. Agents write these files, so only documents that their app
 * just shows open directly. A script, launcher or program would run outside the sandbox: it is
 * shown in its folder instead.
 */
export async function openFile(path: string): Promise<'opened' | 'revealed'> {
  const file = projectFile(path);
  const info = file.query_info(PROPERTIES, Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
  const type = info.get_content_type() ?? '';
  // The type by name alone must agree: file managers go by either.
  const [named] = Gio.content_type_guess(path, null);
  const runs = info.get_attribute_boolean('access::can-execute');
  if (!runs && opensInViewer(type) && opensInViewer(named ?? '')) {
    const app = Gio.AppInfo.get_default_for_type(type, false);
    if (app?.launch([file], launchContext())) return 'opened';
  }
  await revealFile(path);
  return 'revealed';
}

/** Shows the file, selected, in the file manager; or opens its folder where that isn't possible. */
export async function revealFile(path: string): Promise<void> {
  const file = projectFile(path);
  const manager = 'org.freedesktop.FileManager1';
  try {
    await callBus(
      Gio.bus_get_sync(Gio.BusType.SESSION, null),
      [manager, '/org/freedesktop/FileManager1', manager, 'ShowItems'],
      new GLib.Variant('(ass)', [[file.get_uri()], '']),
    );
  } catch (error) {
    if (!(error instanceof GLib.Error)) throw error;
    const folder = file.get_parent()?.get_uri() ?? '';
    Gio.AppInfo.launch_default_for_uri(folder, launchContext());
  }
}

/** The file as other apps take it, pasted or dropped. */
export function fileContent(path: string): Gdk.ContentProvider {
  const uri = projectFile(path).get_uri();
  const bytes = (text: string) => new GLib.Bytes(new TextEncoder().encode(text));
  return Gdk.ContentProvider.new_union([
    // What GNOME's file manager looks for, and what everything else does.
    Gdk.ContentProvider.new_for_bytes('x-special/gnome-copied-files', bytes(`copy\n${uri}`)),
    Gdk.ContentProvider.new_for_bytes('text/uri-list', bytes(`${uri}\r\n`)),
  ]);
}

/** The path with every link and `..` resolved, or undefined if nothing is there. */
function realPath(path: string): string | undefined {
  // GLib has no realpath, so each part is looked at in turn.
  let left = path.split('/').filter(Boolean);
  let real = '';
  // As the kernel does, give up on what is likely a loop.
  for (let links = 0; left.length > 0 && links < 40; ) {
    const [part = '', ...rest] = left;
    left = rest;
    if (part === '.') continue;
    if (part === '..') {
      real = real.slice(0, Math.max(0, real.lastIndexOf('/')));
      continue;
    }
    const next = `${real}/${part}`;
    if (!GLib.file_test(next, GLib.FileTest.IS_SYMLINK)) {
      real = next;
      continue;
    }
    links += 1;
    const target = GLib.file_read_link(next);
    if (target.startsWith('/')) real = '';
    left = [...target.split('/').filter(Boolean), ...left];
  }
  return left.length === 0 && GLib.file_test(real, GLib.FileTest.EXISTS) ? real : undefined;
}
