import Gdk from 'gi://Gdk?version=4.0';
import type Gio from 'gi://Gio?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';
import { z } from 'zod';

/** What the page asks of the window it fills. */
const Request = z.discriminatedUnion('action', [
  /** How much of its top row the buttons cover on each side, in its own pixels. */
  z.object({ action: z.literal('insets') }),
  z.object({ action: z.literal('theme'), dark: z.boolean() }),
  /** The user drags the top row, or double-clicks it. */
  z.object({ action: z.literal('move') }),
  z.object({ action: z.literal('maximize') }),
]);

/** The page's top row, which the buttons sit in, in the page's own pixels. */
const ROW_HEIGHT = 40;

/** The page's text colours, since its theme may differ from the desktop's. */
const CSS = `
.tippi-dark button { color: #e4e4e7; }
.tippi-light button { color: #1e1e21; }
`;

/**
 * The window's own buttons and tippi's menu, laid over the page's top row: there is no title bar.
 * Each side holds what the desktop's settings put there.
 */
export class WindowFrame {
  readonly widget = new Gtk.Overlay();
  readonly #start = side(Gtk.Align.START);
  readonly #end = side(Gtk.Align.END);
  #zoom = 1;

  constructor(
    private readonly window: Gtk.Window,
    content: Gtk.Widget,
    menu: Gio.MenuModel,
  ) {
    this.#start.append(new Gtk.WindowControls({ side: Gtk.PackType.START }));
    this.#end.append(
      new Gtk.MenuButton({
        icon_name: 'open-menu-symbolic',
        menu_model: menu,
        tooltip_text: 'Menu',
        has_frame: false,
        valign: Gtk.Align.CENTER,
      }),
    );
    this.#end.append(new Gtk.WindowControls({ side: Gtk.PackType.END }));
    this.widget.set_child(content);
    this.widget.add_overlay(this.#start);
    this.widget.add_overlay(this.#end);
    const css = new Gtk.CssProvider();
    css.load_from_data(CSS, -1);
    const priority = Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION;
    Gtk.StyleContext.add_provider_for_display(window.get_display(), css, priority);
    this.zoom = 1;
  }

  /** The page's top row grows with its text size, and the buttons stay in its middle. */
  set zoom(zoom: number) {
    this.#zoom = zoom;
    for (const each of [this.#start, this.#end]) each.height_request = ROW_HEIGHT * zoom;
  }

  handle(body: unknown): unknown {
    const request = Request.parse(body);
    switch (request.action) {
      case 'insets':
        return { start: this.#width(this.#start), end: this.#width(this.#end) };
      case 'theme':
        for (const each of [this.#start, this.#end]) {
          each.set_css_classes([request.dark ? 'tippi-dark' : 'tippi-light']);
        }
        return true;
      case 'move':
        this.#move();
        return true;
      case 'maximize':
        if (this.window.is_maximized()) this.window.unmaximize();
        else this.window.maximize();
        return true;
    }
  }

  #width(box: Gtk.Box): number {
    const [, natural] = box.measure(Gtk.Orientation.HORIZONTAL, -1);
    return Math.ceil(natural / this.#zoom);
  }

  /** The desktop takes over from here, until the user lets go. */
  #move(): void {
    const surface = this.window.get_surface();
    const pointer = this.window.get_display().get_default_seat()?.get_pointer();
    if (!surface || !pointer) return;
    const [, x, y] = surface.get_device_position(pointer);
    const toplevel = surface as unknown as Gdk.Toplevel;
    toplevel.begin_move(pointer, Gdk.BUTTON_PRIMARY, x, y, Gdk.CURRENT_TIME);
  }
}

function side(halign: Gtk.Align): Gtk.Box {
  return new Gtk.Box({ halign, valign: Gtk.Align.START, spacing: 6 });
}
