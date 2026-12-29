import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';
import { desktopEntry } from './desktop-entry.js';
import { writeText } from './gio.js';
import { APP_FOLDER, APP_ID, DATA_FOLDER } from './paths.js';

/** A copy, since the one inside the AppImage is there only while tippi runs. */
export const ICON = `${DATA_FOLDER}/icon.png`;

/**
 * Puts tippi in the desktop's list of apps. An AppImage isn't installed, so without this the dock
 * shows a stand-in icon and nothing finds tippi by name. Every start does it, as the file may move.
 * Even with nothing to change: a desktop that looked while the AppImage was gone only looks again
 * when the entry is written.
 */
export function joinAppList(): void {
  const app = GLib.getenv('APPIMAGE');
  if (!app) return;
  const icon = Gio.File.new_for_path(`${APP_FOLDER}/icons/${APP_ID}.png`);
  GLib.mkdir_with_parents(DATA_FOLDER, 0o700);
  icon.copy(Gio.File.new_for_path(ICON), Gio.FileCopyFlags.OVERWRITE, null, null);
  const file = `${GLib.get_user_data_dir()}/applications/${APP_ID}.desktop`;
  writeText(file, desktopEntry(app, ICON));
}
