import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';
import Soup from 'gi://Soup?version=3.0';
import type { RecentChatsLine } from '@tippi/protocol';
import System from 'system';
import { z } from 'zod';
import './url.js';
import { joinAppList } from './app-list.js';
import { replaceApp, SELF_TEST, selfTest, startAgain } from './app-update.js';
import type { EngineLine } from './engine-lines.js';
import { EngineProcess } from './engine-process.js';
import { launchContext, readText, writeText } from './gio.js';
import { logError } from './log.js';
import { loginItem } from './login-item.js';
import { type MenuItem, type MenuState, menuItems } from './menu.js';
import { Notifications } from './notifications.js';
import { APP_FOLDER, APP_ID, DATA_FOLDER } from './paths.js';
import { Power } from './power.js';
import { openFile, revealFile } from './project-file.js';
import { sandboxWorks, setUp, setupStatus, WAKE_HELPER } from './setup.js';
import { followColorScheme } from './theme.js';
import { Tray } from './tray.js';
import { answerKeychain } from './vault-key.js';
import { MainWindow } from './window.js';

const SETUP_ASKED = `${DATA_FOLDER}/setup-asked`;

const NotificationRequest = z.object({ kind: z.string(), sessionId: z.string().optional() });
const FileRequest = z.object({
  action: z.enum(['reveal', 'copy', 'drag', 'quickLook']),
  path: z.string(),
});

/** Wires the engine, the window, the tray and the desktop together. All decisions are the engine's. */
class TippiApp {
  readonly #app = new Gtk.Application({
    application_id: APP_ID,
    flags: Gio.ApplicationFlags.HANDLES_COMMAND_LINE,
  });
  readonly #engine = new EngineProcess({
    state: (state) => this.#window?.show(state),
    line: (line) => this.#handle(line),
    ended: () => {
      this.#menu = { ...this.#menu, chats: [], browsers: [] };
      this.#showMenu();
    },
    keychain: answerKeychain,
  });
  readonly #power = new Power();
  readonly #http = new Soup.Session();
  #window: MainWindow | undefined;
  #tray: Tray | undefined;
  #notifications: Notifications | undefined;
  #menu: MenuState = { chats: [], browsers: [], update: null };
  /** Where the page goes next, after a click outside it. The page takes it once. */
  #pendingPath: string | null = null;
  #updating = Promise.resolve();

  run(args: string[]): number {
    this.#app.connect('startup', () => this.#start());
    this.#app.connect('command-line', (_app, line) => {
      // Opened at login, tippi starts in the tray.
      if (!line.get_arguments().includes('--background')) this.#show();
      return 0;
    });
    return this.#app.run([System.programInvocationName, ...args]);
  }

  #start(): void {
    // Agents work with no window open, until the user quits.
    this.#app.hold();
    this.#addActions();
    try {
      joinAppList();
    } catch (error) {
      // tippi works without it, only with a plain icon.
      logError('app_list.failed', error);
    }
    this.#window = new MainWindow(
      this.#app,
      {
        openFile: (path) => openFile(z.string().parse(path)),
        fileActions: (request) => this.#fileAction(FileRequest.parse(request)),
        pickFolder: () => this.#pickFolder(),
        loginItem: (enabled) => {
          if (typeof enabled === 'boolean') loginItem.set(enabled);
          return loginItem.enabled;
        },
        notifications: (request) => this.#notification(NotificationRequest.parse(request)),
        wakeHelper: async (request) => {
          if (request === 'register') await this.#setUp();
          return WAKE_HELPER.installed ? 'on' : 'off';
        },
        systemSetup: (request) => (request === 'run' ? this.#setUp() : setupStatus()),
      },
      () => this.#engine.retry(),
      () => this.#notifications?.seen(),
    );
    const window = this.#window;
    Gtk.IconTheme.get_for_display(window.widget.get_display()).add_search_path(
      `${APP_FOLDER}/icons`,
    );
    this.#notifications = new Notifications({ inFront: () => window.inFront }, (path) =>
      this.#open(path),
    );
    this.#tray = new Tray((item) => this.#choose(item));
    this.#showMenu();
    followColorScheme().catch((error: unknown) => logError('theme.failed', error));
    this.#engine.start();
  }

  #show(): void {
    this.#window?.present();
    this.#offerSetup();
  }

  #open(path: string): void {
    this.#pendingPath = path;
    this.#window?.present();
    this.#window?.announceOpen();
  }

  #handle(line: EngineLine): void {
    switch (line.event) {
      case 'chats':
        this.#menu = { ...this.#menu, chats: line.chats };
        break;
      case 'browsers':
        this.#menu = { ...this.#menu, browsers: line.projects };
        break;
      case 'update-ready':
        this.#menu = { ...this.#menu, update: line.update };
        break;
      case 'power':
        this.#power.handle(line);
        return;
      case 'notify':
      case 'withdraw':
        this.#notifications?.handle(line);
        return;
      case 'update':
        // One at a time: two would write the same file.
        this.#updating = this.#updating
          .then(() => this.#update(line))
          .catch((error: unknown) => logError('update.failed', error));
        return;
    }
    this.#showMenu();
  }

  async #update({ action, file }: Extract<EngineLine, { event: 'update' }>): Promise<void> {
    if (action === 'restart-engine') return this.#engine.restart();
    // The engine finds and fetches a new app itself. The rest is for Sparkle, on a Mac.
    if (!file) return;
    try {
      await replaceApp(file);
    } catch (error) {
      logError('app.replace_failed', error);
      this.#engine.send({ event: 'app-update', state: { kind: 'failed' } });
      return;
    }
    // Otherwise the new one is there for when the user next starts tippi.
    if (action !== 'install-app') return;
    const shown = this.#window?.widget.get_visible();
    await this.#quit(() => startAgain(shown ? [] : ['--background']));
  }

  #showMenu(): void {
    const items = menuItems(this.#menu, Date.now());
    const waiting = (chat: RecentChatsLine['chats'][number]) => chat.status === 'waiting';
    this.#tray?.show(items, this.#menu.chats.some(waiting));
    const menu = this.#window?.menu;
    if (!menu) return;
    menu.remove_all();
    let section = new Gio.Menu();
    for (const item of items) {
      if (item.kind === 'separator') {
        menu.append_section(null, section);
        section = new Gio.Menu();
        continue;
      }
      const entry = Gio.MenuItem.new(item.label.replaceAll('_', '__'), null);
      const target = item.target === undefined ? null : GLib.Variant.new_string(item.target);
      entry.set_action_and_target_value(`app.${item.action}`, target);
      section.append_item(entry);
    }
    menu.append_section(null, section);
  }

  #choose(item: MenuItem): void {
    if (item.kind === 'separator') return;
    const target = item.target === undefined ? null : GLib.Variant.new_string(item.target);
    this.#app.activate_action(item.action, target);
  }

  #addActions(): void {
    const add = (name: string, run: (target: string) => void, hasTarget = false) => {
      const action = new Gio.SimpleAction({
        name,
        parameter_type: hasTarget ? new GLib.VariantType('s') : null,
      });
      action.connect('activate', (_action, target) => run(target?.deepUnpack<string>() ?? ''));
      this.#app.add_action(action);
    };
    add('open-path', (path) => this.#open(path), true);
    add('open-url', (url) => Gio.AppInfo.launch_default_for_uri(url, launchContext()), true);
    add('stop-chat', (id) => this.#post(`/v1/sessions/${id}/stop`), true);
    add('stop-browsers', () => this.#post('/v1/browser/stop'));
    add('install-update', () => this.#engine.send({ event: 'install-update' }));
    add('show', () => this.#show());
    add('quit', () => {
      this.#quit().catch((error: unknown) => logError('app.quit_failed', error));
    });
    this.#app.set_accels_for_action('app.quit', ['<Control>q']);
  }

  async #quit(last?: () => void): Promise<void> {
    this.#window?.widget.set_visible(false);
    await this.#engine.stop();
    this.#power.release();
    last?.();
    this.#app.quit();
  }

  /** The engine's API, for what the menu does. The engine's next list shows the result. */
  #post(path: string): void {
    const { state } = this.#engine;
    if (state.kind !== 'ready') return;
    const message = Soup.Message.new('POST', `${state.origin}${path}`);
    message.get_request_headers().append('Authorization', `Bearer ${state.token}`);
    this.#http.send_async(message, GLib.PRIORITY_DEFAULT, null, (_session, result) => {
      try {
        this.#http.send_finish(result);
        if (message.get_status() !== Soup.Status.NO_CONTENT) {
          logError('menu.request_refused', `${message.get_status()}`);
        }
      } catch (error) {
        logError('menu.request_failed', error);
      }
    });
  }

  async #fileAction({ action, path }: z.infer<typeof FileRequest>): Promise<true> {
    if (action === 'reveal') await revealFile(path);
    else if (action === 'copy') this.#window?.copyFile(path);
    else if (action === 'drag') this.#window?.dragFile(path);
    else throw new Error('Only a Mac has Quick Look');
    return true;
  }

  #pickFolder(): Promise<string | null> {
    const dialog = new Gtk.FileChooserNative({
      title: 'Add Folder',
      action: Gtk.FileChooserAction.SELECT_FOLDER,
      accept_label: 'Add Folder',
      transient_for: this.#window?.widget,
      modal: true,
    });
    return new Promise((resolve) => {
      dialog.connect('response', (_dialog, response) => {
        const folder = response === Gtk.ResponseType.ACCEPT ? dialog.get_file() : null;
        dialog.destroy();
        resolve(folder?.get_path() ?? null);
      });
      dialog.show();
    });
  }

  #notification({ kind, sessionId }: z.infer<typeof NotificationRequest>): unknown {
    switch (kind) {
      case 'viewing':
        if (sessionId) this.#notifications?.setViewing(sessionId);
        return null;
      case 'left':
        this.#notifications?.left(sessionId);
        return null;
      // Linux desktops ask no permission: the user turns an app's notifications off in Settings.
      case 'permission':
      case 'request-permission':
        return 'granted';
      case 'take-open': {
        const path = this.#pendingPath;
        this.#pendingPath = null;
        return path;
      }
      default:
        return null;
    }
  }

  async #setUp(): Promise<'needed' | 'done'> {
    const status = await setUp();
    this.#power.sendWake();
    return status;
  }

  /** On first run, says what the admin prompt is for before it shows. Once: Settings has it too. */
  #offerSetup(): void {
    if (readText(SETUP_ASKED) !== undefined || setupStatus() === 'done') return;
    writeText(SETUP_ASKED, '');
    const dialog = new Gtk.MessageDialog({
      transient_for: this.#window?.widget,
      modal: true,
      text: 'Set up tippi’s sandbox',
      secondary_text:
        'Agents run commands in a sandbox, so they can only change files in their own project. ' +
        'Your system asks for your password once, to install it and to let tippi wake this ' +
        'computer for scheduled jobs. Without it, agents can’t run commands, and on some systems ' +
        'can’t browse the web.',
    });
    dialog.add_button('Not now', Gtk.ResponseType.CANCEL);
    dialog.add_button('Set up', Gtk.ResponseType.ACCEPT);
    dialog.set_default_response(Gtk.ResponseType.ACCEPT);
    dialog.connect('response', (_dialog, response) => {
      dialog.destroy();
      if (response !== Gtk.ResponseType.ACCEPT) return;
      this.#setUp().catch((error: unknown) => this.#say('The setup didn’t finish', error));
    });
    dialog.present();
  }

  #say(text: string, error: unknown): void {
    const dialog = new Gtk.MessageDialog({
      transient_for: this.#window?.widget,
      modal: true,
      text,
      secondary_text: error instanceof Error ? error.message : String(error),
    });
    dialog.add_button('OK', Gtk.ResponseType.OK);
    dialog.connect('response', () => dialog.destroy());
    dialog.present();
  }
}

Gtk.init();
if (ARGV[0] === SELF_TEST) {
  selfTest();
  System.exit(0);
}
Gtk.Window.set_default_icon_name(APP_ID);
// WebKit runs pages in a sandbox of its own, also made by bubblewrap. Before the setup there may
// be none, and WebKit would show nothing. What it shows comes from tippi's own engine.
if (!sandboxWorks()) GLib.setenv('WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS', '1', true);
// No `await` above this line: GJS settles no promise while the app runs inside one.
System.exit(new TippiApp().run(ARGV));
