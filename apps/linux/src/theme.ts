import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';
import { callBus } from './gio.js';

const PORTAL = 'org.freedesktop.portal.Desktop';
const PATH = '/org/freedesktop/portal/desktop';
const SETTINGS = 'org.freedesktop.portal.Settings';
const APPEARANCE = 'org.freedesktop.appearance';
const PREFER_DARK = 1;

/**
 * Follows the desktop's light or dark setting. Plain GTK doesn't by itself, and the page's
 * "System" theme takes its answer from GTK.
 */
export async function followColorScheme(): Promise<void> {
  const bus = Gio.bus_get_sync(Gio.BusType.SESSION, null);
  const apply = (scheme: unknown) => {
    const settings = Gtk.Settings.get_default();
    if (settings) settings.gtk_application_prefer_dark_theme = scheme === PREFER_DARK;
  };
  bus.signal_subscribe(
    PORTAL,
    SETTINGS,
    'SettingChanged',
    PATH,
    APPEARANCE,
    Gio.DBusSignalFlags.NONE,
    (_bus, _sender, _path, _iface, _signal, parameters) => {
      const [, key, value] = parameters.recursiveUnpack<[string, string, unknown]>();
      if (key === 'color-scheme') apply(value);
    },
  );
  try {
    const parameters = new GLib.Variant('(ss)', [APPEARANCE, 'color-scheme']);
    const reply = await callBus(bus, [PORTAL, PATH, SETTINGS, 'Read'], parameters);
    const [value] = reply.recursiveUnpack<[unknown]>();
    apply(value);
  } catch (error) {
    if (!(error instanceof GLib.Error)) throw error;
    // A desktop without the portal keeps GTK's own theme.
  }
}
