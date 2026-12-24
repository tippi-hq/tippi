import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';
import { callBus } from './gio.js';
import { logError } from './log.js';
import type { MenuItem } from './menu.js';
import { APP_FOLDER } from './paths.js';

const WATCHER = 'org.kde.StatusNotifierWatcher';
const ITEM_PATH = '/StatusNotifierItem';
const MENU_PATH = '/StatusNotifierItem/Menu';

const ITEM = `<node><interface name="org.kde.StatusNotifierItem">
  <property name="Category" type="s" access="read"/>
  <property name="Id" type="s" access="read"/>
  <property name="Title" type="s" access="read"/>
  <property name="Status" type="s" access="read"/>
  <property name="IconName" type="s" access="read"/>
  <property name="IconThemePath" type="s" access="read"/>
  <property name="ItemIsMenu" type="b" access="read"/>
  <property name="Menu" type="o" access="read"/>
  <method name="Activate"><arg type="i" direction="in"/><arg type="i" direction="in"/></method>
  <method name="SecondaryActivate"><arg type="i" direction="in"/><arg type="i" direction="in"/></method>
  <method name="ContextMenu"><arg type="i" direction="in"/><arg type="i" direction="in"/></method>
  <method name="Scroll"><arg type="i" direction="in"/><arg type="s" direction="in"/></method>
  <signal name="NewIcon"/>
</interface></node>`;

const MENU = `<node><interface name="com.canonical.dbusmenu">
  <property name="Version" type="u" access="read"/>
  <property name="TextDirection" type="s" access="read"/>
  <property name="Status" type="s" access="read"/>
  <property name="IconThemePath" type="as" access="read"/>
  <method name="GetLayout">
    <arg type="i" direction="in"/><arg type="i" direction="in"/><arg type="as" direction="in"/>
    <arg type="u" direction="out"/><arg type="(ia{sv}av)" direction="out"/>
  </method>
  <method name="GetGroupProperties">
    <arg type="ai" direction="in"/><arg type="as" direction="in"/><arg type="a(ia{sv})" direction="out"/>
  </method>
  <method name="GetProperty">
    <arg type="i" direction="in"/><arg type="s" direction="in"/><arg type="v" direction="out"/>
  </method>
  <method name="Event">
    <arg type="i" direction="in"/><arg type="s" direction="in"/><arg type="v" direction="in"/><arg type="u" direction="in"/>
  </method>
  <method name="EventGroup">
    <arg type="a(isvu)" direction="in"/><arg type="ai" direction="out"/>
  </method>
  <method name="AboutToShow"><arg type="i" direction="in"/><arg type="b" direction="out"/></method>
  <method name="AboutToShowGroup">
    <arg type="ai" direction="in"/><arg type="ai" direction="out"/><arg type="ai" direction="out"/>
  </method>
  <signal name="LayoutUpdated"><arg type="u"/><arg type="i"/></signal>
</interface></node>`;

type Properties = Record<string, GLib.Variant>;

/**
 * tippi's tray icon, in the two D-Bus protocols every Linux tray speaks: StatusNotifierItem for
 * the icon and dbusmenu for its menu. A desktop without a tray (GNOME without its extension) never
 * shows it, and the window's own menu has the same items.
 */
export class Tray {
  #items: MenuItem[] = [];
  #waiting = false;
  #revision = 1;
  readonly #bus = Gio.bus_get_sync(Gio.BusType.SESSION, null);
  readonly #item: Gio.DBusExportedObject;
  readonly #menu: Gio.DBusExportedObject;

  constructor(private readonly run: (item: MenuItem) => void) {
    const icon = () => (this.#waiting ? 'tippi-tray-waiting-symbolic' : 'tippi-tray-symbolic');
    this.#item = Gio.DBusExportedObject.wrapJSObject(ITEM, {
      Category: 'ApplicationStatus',
      Id: 'tippi',
      Title: 'tippi',
      Status: 'Active',
      IconThemePath: `${APP_FOLDER}/icons`,
      ItemIsMenu: false,
      Menu: MENU_PATH,
      Activate: () => this.run({ kind: 'item', label: '', action: 'show' }),
      SecondaryActivate: () => undefined,
      ContextMenu: () => undefined,
      Scroll: () => undefined,
      get IconName() {
        return icon();
      },
    });
    this.#menu = Gio.DBusExportedObject.wrapJSObject(MENU, {
      Version: 3,
      TextDirection: 'ltr',
      Status: 'normal',
      IconThemePath: [],
      GetLayout: (parent: number) => [this.#revision, this.#layout(parent)],
      GetGroupProperties: (ids: number[]) =>
        (ids.length > 0 ? ids : this.#items.map((_, index) => index + 1)).map((id) => [
          id,
          this.#properties(id),
        ]),
      GetProperty: (id: number, name: string) =>
        this.#properties(id)[name] ?? GLib.Variant.new_string(''),
      Event: (id: number, event: string) => this.#event(id, event),
      EventGroup: (events: [number, string, GLib.Variant, number][]) => {
        for (const [id, event] of events) this.#event(id, event);
        return [];
      },
      AboutToShow: () => false,
      AboutToShowGroup: () => [[], []],
    });
    this.#item.export(this.#bus, ITEM_PATH);
    this.#menu.export(this.#bus, MENU_PATH);
    // The tray may start after tippi, or restart: register each time it appears.
    Gio.bus_watch_name(
      Gio.BusType.SESSION,
      WATCHER,
      Gio.BusNameWatcherFlags.NONE,
      () => this.#register(),
      () => undefined,
    );
  }

  /** Shows the items, with a dot on the icon while a chat waits on the user. */
  show(items: MenuItem[], waiting: boolean): void {
    this.#items = items;
    this.#revision += 1;
    this.#menu.emit_signal('LayoutUpdated', new GLib.Variant('(ui)', [this.#revision, 0]));
    if (waiting === this.#waiting) return;
    this.#waiting = waiting;
    this.#item.emit_signal('NewIcon', new GLib.Variant('()', []));
  }

  #register(): void {
    const name = this.#bus.get_unique_name() ?? '';
    callBus(
      this.#bus,
      [WATCHER, '/StatusNotifierWatcher', WATCHER, 'RegisterStatusNotifierItem'],
      new GLib.Variant('(s)', [name]),
    ).catch((error: unknown) => logError('tray.register_failed', error));
  }

  #event(id: number, event: string): void {
    const item = this.#items[id - 1];
    if (event !== 'clicked' || item?.kind !== 'item') return;
    // Answer the tray first: some freeze their menu until the call returns.
    GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
      this.run(item);
      return GLib.SOURCE_REMOVE;
    });
  }

  /** The menu is one flat list: item 0 holds the rest, which are numbered from 1. */
  #layout(parent: number): [number, Properties, GLib.Variant[]] {
    const children = parent === 0 ? this.#items.map((_, index) => index + 1) : [];
    return [
      parent,
      this.#properties(parent),
      children.map((id) => new GLib.Variant('(ia{sv}av)', [id, this.#properties(id), []])),
    ];
  }

  #properties(id: number): Properties {
    if (id === 0) return { 'children-display': GLib.Variant.new_string('submenu') };
    const item = this.#items[id - 1];
    if (!item || item.kind === 'separator') return { type: GLib.Variant.new_string('separator') };
    // An underscore marks the next letter as the item's key, unless it is doubled.
    return { label: GLib.Variant.new_string(item.label.replaceAll('_', '__')) };
  }
}
