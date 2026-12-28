// Stands in for the desktop: the tray, the notification service and the file manager, on the
// session bus. Writes each call as a JSON line, and does what the lines on its stdin say.
import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';

const say = (line) => print(JSON.stringify(line));
const bus = Gio.bus_get_sync(Gio.BusType.SESSION, null);
let tray;
let notified = 0;

const own = (name, path, xml, object) => {
  const exported = Gio.DBusExportedObject.wrapJSObject(xml, object);
  exported.export(bus, path);
  Gio.bus_own_name_on_connection(bus, name, Gio.BusNameOwnerFlags.NONE, null, null);
  return exported;
};

own(
  'org.kde.StatusNotifierWatcher',
  '/StatusNotifierWatcher',
  `<node><interface name="org.kde.StatusNotifierWatcher">
    <method name="RegisterStatusNotifierItem"><arg type="s" direction="in"/></method>
  </interface></node>`,
  {
    RegisterStatusNotifierItem(name) {
      tray = name;
      say({ call: 'tray' });
    },
  },
);
const notifications = own(
  'org.freedesktop.Notifications',
  '/org/freedesktop/Notifications',
  `<node><interface name="org.freedesktop.Notifications">
    <method name="Notify">
      <arg type="s" direction="in"/><arg type="u" direction="in"/><arg type="s" direction="in"/>
      <arg type="s" direction="in"/><arg type="s" direction="in"/><arg type="as" direction="in"/>
      <arg type="a{sv}" direction="in"/><arg type="i" direction="in"/><arg type="u" direction="out"/>
    </method>
    <method name="CloseNotification"><arg type="u" direction="in"/></method>
    <signal name="ActionInvoked"><arg type="u"/><arg type="s"/></signal>
  </interface></node>`,
  {
    Notify(_app, replaces, _icon, title, body, _actions, hints) {
      const urgency = hints.urgency.deepUnpack();
      say({ call: 'notify', id: ++notified, replaces, title, body, urgency });
      return notified;
    },
    CloseNotification: (id) => say({ call: 'close', id }),
  },
);
own(
  'org.freedesktop.FileManager1',
  '/org/freedesktop/FileManager1',
  `<node><interface name="org.freedesktop.FileManager1">
    <method name="ShowItems"><arg type="as" direction="in"/><arg type="s" direction="in"/></method>
  </interface></node>`,
  { ShowItems: ([uri]) => say({ call: 'reveal', uri }) },
);

const MENU = ['/StatusNotifierItem/Menu', 'com.canonical.dbusmenu'];
const ask = (path, iface, method, parameters) =>
  new Promise((resolve, reject) =>
    bus.call(tray, path, iface, method, parameters, null, 0, 5000, null, (_bus, result) => {
      try {
        resolve(bus.call_finish(result).recursiveUnpack());
      } catch (error) {
        reject(error);
      }
    }),
  );

async function menu() {
  const parameters = new GLib.Variant('(iias)', [0, -1, []]);
  const [, [, , children]] = await ask(...MENU, 'GetLayout', parameters);
  return children.map(([id, { label }]) => ({ id, label: label ?? '-' }));
}

const commands = {
  async menu() {
    const labels = (await menu()).map(({ label }) => label);
    const icon = new GLib.Variant('(ss)', ['org.kde.StatusNotifierItem', 'IconName']);
    const [iconName] = await ask(
      '/StatusNotifierItem',
      'org.freedesktop.DBus.Properties',
      'Get',
      icon,
    );
    say({ call: 'menu', iconName, labels });
  },
  async choose({ label }) {
    const item = (await menu()).find((each) => each.label.startsWith(label));
    const data = GLib.Variant.new_string('');
    await ask(...MENU, 'Event', new GLib.Variant('(isvu)', [item.id, 'clicked', data, 0]));
  },
  click: ({ id }) =>
    notifications.emit_signal('ActionInvoked', new GLib.Variant('(us)', [id, 'default'])),
};

const input = new Gio.DataInputStream({ base_stream: Gio.UnixInputStream.new(0, false) });
const listen = () =>
  input.read_line_async(0, null, (_input, result) => {
    const [text] = input.read_line_finish_utf8(result);
    if (text === null) return loop.quit();
    const command = JSON.parse(text);
    Promise.resolve(commands[command.do](command)).catch((error) =>
      say({ call: 'failed', error: `${error}` }),
    );
    listen();
  });
const loop = new GLib.MainLoop(null, false);
listen();
say({ call: 'started' });
loop.run();
