import Gdk from 'gi://Gdk?version=4.0';
import Gio from 'gi://Gio?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';
import WebKit from 'gi://WebKit?version=6.0';
import { type Handlers, installBridge } from './bridge.js';
import type { EngineState } from './engine-process.js';
import { launchContext } from './gio.js';
import { APP_FOLDER, APP_ID, DATA_FOLDER } from './paths.js';
import { fileContent } from './project-file.js';
import { WindowFrame } from './window-frame.js';

/** Below this the page switches to its narrow layout, which hides the sidebar. */
const MIN_WIDTH = 1024;
const MIN_HEIGHT = 560;

/** The app's one window: the engine-served web UI, or what stands in for it until it is ready. */
export class MainWindow {
  readonly #window: Gtk.ApplicationWindow;
  readonly #stack = new Gtk.Stack({ hexpand: true, vexpand: true });
  readonly #problem = new Gtk.Label({ wrap: true, max_width_chars: 60 });
  readonly #view: WebKit.WebView;
  readonly #menu = new Gio.Menu();
  readonly #frame: WindowFrame;
  #origin: string | undefined;

  constructor(app: Gtk.Application, handlers: Handlers, retry: () => void, focused: () => void) {
    const manager = new WebKit.UserContentManager();
    installBridge(manager, {
      ...handlers,
      pageZoom: (zoom) => this.#setZoom(zoom),
      window: (request) => this.#frame.handle(request),
    });
    this.#view = new WebKit.WebView({
      user_content_manager: manager,
      network_session: WebKit.NetworkSession.new(
        `${DATA_FOLDER}/webview`,
        `${DATA_FOLDER}/webview`,
      ),
    });
    this.#view.connect('decide-policy', (_view, decision, type) => this.#decide(decision, type));
    this.#view.connect('create', (_view, action) => {
      this.#openOutside(action.get_request().get_uri());
      // Never a second window: a null view means none was made.
      return null as unknown as Gtk.Widget;
    });
    // A browser's right-click menu has no place in the app, except its Cut, Copy and Paste.
    this.#view.connect('context-menu', (_view, _menu, hit) => !hit.context_is_editable());
    this.#view.connect('web-process-terminated', () => this.#view.reload());

    this.#stack.add_named(movable(this.#starting()), 'starting');
    this.#stack.add_named(movable(this.#failed(retry)), 'failed');
    this.#stack.add_named(this.#view, 'page');
    this.#window = new Gtk.ApplicationWindow({
      application: app,
      title: 'tippi',
      icon_name: APP_ID,
      default_width: 1240,
      default_height: 860,
      // Hidden: with none at all the desktop would add its own.
      titlebar: new Gtk.Box({ visible: false }),
      // Rounds the page's corners with the window's.
      overflow: Gtk.Overflow.HIDDEN,
      // Agents keep working with the window closed.
      hide_on_close: true,
    });
    this.#frame = new WindowFrame(this.#window, this.#stack, this.#menu);
    this.#window.child = this.#frame.widget;
    this.#window.connect('notify::is-active', () => {
      if (this.inFront) focused();
    });
    this.#setMinSize(1);
  }

  get inFront(): boolean {
    return this.#window.is_visible() && this.#window.is_active;
  }

  get menu(): Gio.Menu {
    return this.#menu;
  }

  get widget(): Gtk.Window {
    return this.#window;
  }

  present(): void {
    this.#window.present();
    this.#view.grab_focus();
  }

  show(state: EngineState): void {
    if (state.kind === 'failed') this.#problem.label = state.message;
    if (state.kind === 'ready' && state.origin !== this.#origin) {
      // A restarted engine has a new port and token: load its own link.
      this.#origin = state.origin;
      this.#view.load_uri(state.url);
    }
    this.#stack.visible_child_name = state.kind === 'ready' ? 'page' : state.kind;
  }

  /** Tells the page there is somewhere to go, which it then asks for. */
  announceOpen(): void {
    const script = "dispatchEvent(new Event('tippi-open'))";
    this.#view.evaluate_javascript(script, -1, null, null, null, null);
  }

  copyFile(path: string): void {
    this.#window.get_clipboard().set_content(fileContent(path));
  }

  /** A web page can't drag a real file out, so the window starts the drag for it. */
  dragFile(path: string): void {
    const surface = this.#window.get_surface();
    const device = this.#window.get_display().get_default_seat()?.get_pointer();
    if (!surface || !device) return;
    const [, x, y] = surface.get_device_position(device);
    // Copy only: dragging an artifact out must not take it from the chat's folder.
    const drag = Gdk.Drag.begin(surface, device, fileContent(path), Gdk.DragAction.COPY, x, y);
    if (drag) Gtk.DragIcon.set_from_paintable(drag, documentIcon(this.#window), 0, 0);
  }

  #setZoom(zoom: unknown): void {
    if (typeof zoom !== 'number' || !(zoom >= 0.5 && zoom <= 3)) return;
    this.#view.zoom_level = zoom;
    this.#frame.zoom = zoom;
    this.#setMinSize(zoom);
  }

  /** The page needs its width in its own pixels, as far as the screen allows. */
  #setMinSize(zoom: number): void {
    const monitors = this.#window.get_display().get_monitors();
    let widest = 0;
    for (let index = 0; index < monitors.get_n_items(); index++) {
      const monitor = monitors.get_item(index) as Gdk.Monitor;
      widest = Math.max(widest, monitor.get_geometry().width);
    }
    this.#stack.set_size_request(Math.min(MIN_WIDTH * zoom, widest || MIN_WIDTH), MIN_HEIGHT);
  }

  #decide(decision: WebKit.PolicyDecision, type: WebKit.PolicyDecisionType): boolean {
    if (type === WebKit.PolicyDecisionType.RESPONSE) return false;
    if (!(decision instanceof WebKit.NavigationPolicyDecision)) return false;
    const action = decision.get_navigation_action();
    const url = action.get_request().get_uri();
    const inside = url === this.#origin || url.startsWith(`${this.#origin}/`);
    // Markup the page itself puts in a frame, such as the preview of a Word file.
    if (inside || url === 'about:srcdoc' || url === 'about:blank') {
      decision.use();
      return true;
    }
    // A page an agent wrote runs in a frame: only the user's click there opens the browser.
    if (action.is_user_gesture()) this.#openOutside(url);
    decision.ignore();
    return true;
  }

  /** Web and mail links open in their apps. The engine's never do: a browser has no token for it. */
  #openOutside(url: string): void {
    if (this.#origin && url.startsWith(this.#origin)) return;
    if (/^(https?|mailto):/i.test(url)) Gio.AppInfo.launch_default_for_uri(url, launchContext());
  }

  #starting(): Gtk.Widget {
    const box = centred();
    box.append(Gtk.Image.new_from_file(`${APP_FOLDER}/icons/${APP_ID}.png`));
    (box.get_first_child() as Gtk.Image).pixel_size = 64;
    box.append(new Gtk.Label({ label: 'tippi', css_classes: ['title-1'] }));
    const progress = new Gtk.Box({ spacing: 10, halign: Gtk.Align.CENTER });
    progress.append(new Gtk.Spinner({ spinning: true }));
    progress.append(new Gtk.Label({ label: 'Starting the engine', css_classes: ['dim-label'] }));
    box.append(progress);
    return box;
  }

  #failed(retry: () => void): Gtk.Widget {
    const box = centred();
    box.append(new Gtk.Label({ label: 'tippi isn’t running', css_classes: ['title-2'] }));
    box.append(this.#problem);
    const button = new Gtk.Button({ label: 'Try again', halign: Gtk.Align.CENTER });
    button.connect('clicked', retry);
    box.append(button);
    return box;
  }
}

/** Until the page is there, dragging anywhere moves the window. */
function movable(child: Gtk.Widget): Gtk.Widget {
  return new Gtk.WindowHandle({ child });
}

function centred(): Gtk.Box {
  return new Gtk.Box({
    orientation: Gtk.Orientation.VERTICAL,
    spacing: 18,
    halign: Gtk.Align.CENTER,
    valign: Gtk.Align.CENTER,
  });
}

function documentIcon(widget: Gtk.Widget): Gdk.Paintable {
  const theme = Gtk.IconTheme.get_for_display(widget.get_display());
  return theme.lookup_icon('text-x-generic', null, 32, 1, Gtk.TextDirection.NONE, 0);
}
