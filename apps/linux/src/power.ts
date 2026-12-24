import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';
import type { PowerLine } from '@tippi/protocol';
import { run } from './gio.js';
import { logError } from './log.js';
import { WAKE_HELPER } from './setup.js';

const LOGIND = 'org.freedesktop.login1';

/**
 * Applies the engine's power lines: keeps the computer awake while a scheduled run is going, and
 * has the wake helper wake it for the next one.
 */
export class Power {
  /** Holding this open is what keeps the computer awake. */
  #awake: number | undefined;
  #wakeAt: number | null = null;
  #sent: number | null = null;

  handle(line: PowerLine): void {
    this.#wakeAt = line.wakeAt;
    this.sendWake();
    try {
      if (line.keepAwake) this.#awake ??= inhibitSleep();
      else this.release();
    } catch (error) {
      logError('power.inhibit_failed', error);
    }
  }

  /** Hands the helper the latest wake time, if it is installed and doesn't have it yet. */
  sendWake(): void {
    const at = this.#wakeAt !== null && this.#wakeAt > Date.now() ? this.#wakeAt : null;
    if (at === this.#sent || !WAKE_HELPER.installed) return;
    this.#sent = at;
    const time = at === null ? 'off' : String(Math.floor(at / 1000));
    run(['pkexec', WAKE_HELPER.path, time])
      .then((status) => {
        if (status !== 0) logError('power.wake_failed', `exit ${status}`);
      })
      .catch((error: unknown) => logError('power.wake_failed', error));
  }

  release(): void {
    if (this.#awake !== undefined) GLib.close(this.#awake);
    this.#awake = undefined;
  }
}

function inhibitSleep(): number {
  const bus = Gio.bus_get_sync(Gio.BusType.SYSTEM, null);
  const [reply, files] = bus.call_with_unix_fd_list_sync(
    LOGIND,
    '/org/freedesktop/login1',
    `${LOGIND}.Manager`,
    'Inhibit',
    new GLib.Variant('(ssss)', ['sleep', 'tippi', 'A scheduled job is running', 'block']),
    new GLib.VariantType('(h)'),
    Gio.DBusCallFlags.NONE,
    5000,
    null,
    null,
  );
  const [index] = reply.deepUnpack<[number]>();
  if (!files) throw new Error('logind gave no lock');
  return files.get(index);
}
