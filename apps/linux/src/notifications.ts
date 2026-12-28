import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';
import type { DesktopNotice } from '@tippi/protocol';
import { callBus } from './gio.js';
import { logError } from './log.js';
import { APP_FOLDER, APP_ID } from './paths.js';

const NAME = 'org.freedesktop.Notifications';
const PATH = '/org/freedesktop/Notifications';
const URGENCY = { low: 0, normal: 1, critical: 2 };

interface Shown {
  serverId: number;
  sessionId: string;
  focusId: string | null;
}

/**
 * Shows the engine's notifications on the desktop. The engine decides what to notify; this only
 * posts, withdraws, and opens the chat when one is clicked.
 */
export class Notifications {
  /** The chat the page shows, if any. Nothing is posted for it while the window is in front. */
  #viewing: string | undefined;
  readonly #shown = new Map<string, Shown>();
  readonly #bus = Gio.bus_get_sync(Gio.BusType.SESSION, null);
  /** Each waits for the one before, so a withdraw never runs before the post it cancels. */
  #applying: Promise<void> = Promise.resolve();

  constructor(
    private readonly window: { inFront(): boolean },
    private readonly open: (path: string) => void,
  ) {
    const on = (signal: string, then: (serverId: number) => void) =>
      this.#bus.signal_subscribe(
        NAME,
        NAME,
        signal,
        PATH,
        null,
        Gio.DBusSignalFlags.NONE,
        (_bus, _sender, _path, _iface, _signal, parameters) => {
          const [serverId] = parameters.deepUnpack<[number, unknown]>();
          then(serverId);
        },
      );
    on('ActionInvoked', (serverId) => this.#clicked(serverId));
    on('NotificationClosed', (serverId) => {
      const found = this.#find(serverId);
      if (found) this.#shown.delete(found[0]);
    });
  }

  handle(notice: DesktopNotice): void {
    this.#applying = this.#applying
      .then(() => (notice.event === 'notify' ? this.#post(notice) : this.#withdraw(notice.id)))
      .catch((error: unknown) => logError('notifications.failed', error));
  }

  setViewing(sessionId: string): void {
    this.#viewing = sessionId;
    this.seen();
  }

  /** Only the chat on screen can leave it: the next chat's page may have said so first. */
  left(sessionId?: string): void {
    if (sessionId === undefined || this.#viewing === sessionId) this.#viewing = undefined;
  }

  /** Opening a chat, or coming back to the window on it, settles what it notified about. */
  seen(): void {
    if (!this.window.inFront()) return;
    for (const [id, { sessionId }] of this.#shown) {
      if (sessionId === this.#viewing) this.handle({ event: 'withdraw', id });
    }
  }

  async #post(notice: Extract<DesktopNotice, { event: 'notify' }>): Promise<void> {
    if (this.#viewing === notice.sessionId && this.window.inFront()) return;
    const urgent = notice.urgency === 'time-sensitive';
    // The desktop decides what to do with low urgency: most show no banner for it, a few still do.
    const urgency = notice.quiet ? URGENCY.low : urgent ? URGENCY.critical : URGENCY.normal;
    const hints: Record<string, GLib.Variant> = {
      urgency: GLib.Variant.new_byte(urgency),
      'desktop-entry': GLib.Variant.new_string(APP_ID),
      ...(notice.sound
        ? { 'sound-name': GLib.Variant.new_string('message-new-instant') }
        : { 'suppress-sound': GLib.Variant.new_boolean(true) }),
    };
    const reply = await callBus(
      this.#bus,
      [NAME, PATH, NAME, 'Notify'],
      new GLib.Variant('(susssasa{sv}i)', [
        'tippi',
        this.#shown.get(notice.id)?.serverId ?? 0,
        `${APP_FOLDER}/icons/${APP_ID}.png`,
        notice.title,
        // The body may hold simple markup, and an agent's words must not be read as any.
        GLib.markup_escape_text(notice.body, -1),
        ['default', 'Open'],
        hints,
        -1,
      ]),
    );
    const [serverId] = reply.deepUnpack<[number]>();
    this.#shown.set(notice.id, { serverId, sessionId: notice.sessionId, focusId: notice.focusId });
  }

  async #withdraw(id: string): Promise<void> {
    const shown = this.#shown.get(id);
    if (!shown) return;
    this.#shown.delete(id);
    const parameters = new GLib.Variant('(u)', [shown.serverId]);
    await callBus(this.#bus, [NAME, PATH, NAME, 'CloseNotification'], parameters);
  }

  #clicked(serverId: number): void {
    const found = this.#find(serverId);
    if (!found) return;
    const { sessionId, focusId } = found[1];
    this.open(`/chat/${sessionId}${focusId ? `?focus=${focusId}` : ''}`);
  }

  #find(serverId: number): [string, Shown] | undefined {
    return [...this.#shown].find(([, shown]) => shown.serverId === serverId);
  }
}
