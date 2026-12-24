import GLib from 'gi://GLib?version=2.0';
import { ICON } from './app-list.js';
import { desktopEntry } from './desktop-entry.js';
import { readText, writeText } from './gio.js';
import { APP_ID } from './paths.js';

const FILE = GLib.build_filenamev([GLib.get_user_config_dir(), 'autostart', `${APP_ID}.desktop`]);

/** "Open tippi at login": a file in the folder every desktop starts apps from. */
export const loginItem = {
  get enabled(): boolean {
    const text = readText(FILE);
    return text !== undefined && !/^Hidden=true$/m.test(text);
  },
  set(on: boolean): void {
    if (!on) {
      GLib.unlink(FILE);
      return;
    }
    const app = GLib.getenv('APPIMAGE');
    if (!app) throw new Error('Only the tippi AppImage can open at login');
    writeText(FILE, desktopEntry(app, ICON, true));
  },
};
