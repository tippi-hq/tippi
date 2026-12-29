import type { DesktopNotice, PhoneNews as News, PhoneNotice, ToldNews } from '@tippi/protocol';
import type { Clock } from '../clock.js';
import { newId } from '../ids.js';
import { log } from '../log.js';
import type { NoticeFor, Types } from '../notifications/notifier.js';
import type { PhoneStore } from './phone-store.js';
import type { WakePhone } from './wake.js';

/** What happens together is told together. */
const GATHER_MS = 1000;
const LOOK_AGAIN_MS = 60_000;
const LONGEST_RETRY_MS = 60 * 60_000;
/** Older news is no news. */
const LASTS_MS = 24 * 60 * 60_000;
const MOST = 50;

interface Waiting {
  /** The engine's own ID for what it is about, which can come up again: a task may ask twice. */
  about: string;
  notice: PhoneNotice;
  /** What the phone wants to know about. */
  types: Types;
  at: number;
  /** The phone was woken for it. */
  isSent: boolean;
  /** The phone has asked, and may be showing it. */
  isAsked: boolean;
  /** It replaced one the phone had asked for, which the phone has yet to say it has shown. */
  isReplacement: boolean;
}

interface PhoneState {
  /** By the notice's ID, oldest first. */
  waiting: Map<string, Waiting>;
  /** What each notice is about that the phone shows, to take it back once it is over. */
  shown: Map<string, string>;
  /** The IDs of notices to take back. */
  withdrawn: Set<string>;
  timer?: ReturnType<typeof setTimeout>;
  retryMs: number;
}

export interface PhoneNewsDeps {
  store: PhoneStore;
  clock: Clock;
  wake: WakePhone;
  isAtComputer(): Promise<boolean>;
  /** Whether the phone has the app open, and so sees what happens by itself. */
  isWatching(phone: string): boolean;
  /** Whether a chat has something in it that the user hasn't seen. */
  isUnread(sessionId: string): Promise<boolean>;
  /** Whether that is an update of these types: a run that found nothing new isn’t one. */
  hasUpdates(sessionId: string, types: Types): Promise<boolean>;
}

/**
 * What each phone has yet to be told (APP-2). A push says nothing, so the engine wakes the phone, which
 * then asks for its news over the encrypted link. Kept in memory: after a restart, the chats still say
 * what waits for the user.
 */
export class PhoneNews {
  readonly #phones = new Map<string, PhoneState>();
  #stopped = false;

  constructor(private readonly deps: PhoneNewsDeps) {}

  /** Takes what the engine tells its user. `noticeFor` says it by what each phone wants to know. */
  async take(notice: DesktopNotice, noticeFor?: NoticeFor): Promise<void> {
    if (notice.event === 'withdraw') return this.#withdraw(notice.id);
    for (const { id, notify } of await this.deps.store.wakeable()) {
      if (!notify.types[notice.type]) continue;
      const { event: _, sound: __, ...kept } = (await noticeFor?.(notify.types)) ?? notice;
      const { waiting, shown } = this.#phone(id);
      const about = kept.id;
      // Until it is over, saying it again changes nothing. After that, it is another notice.
      const [known] =
        [...waiting].find(([, each]) => each.about === about) ??
        [...shown].find(([, each]) => each === about) ??
        [];
      const occurrence = known ?? `${about}:${newId()}`;
      const before = waiting.get(occurrence);
      const isAsked = before?.isAsked ?? false;
      // The phone never got the one that was to alert, so this one does.
      const quiet = kept.quiet && (!before || isAsked || before.notice.quiet);
      waiting.set(occurrence, {
        about,
        notice: { ...kept, id: occurrence, quiet },
        types: notify.types,
        at: this.deps.clock.now(),
        isSent: false,
        isAsked: false,
        isReplacement: isAsked || (before?.isReplacement ?? false),
      });
      for (const oldest of [...waiting.keys()].slice(0, -MOST)) waiting.delete(oldest);
      this.#soon(id, GATHER_MS);
    }
  }

  /** What a phone asks for once it is awake. It says afterwards what it has shown and taken back. */
  async news(phone: string): Promise<News> {
    const state = this.#phones.get(phone);
    if (!state) return { notices: [], withdrawn: [] };
    this.#dropOld(state);
    await this.#dropSeen(state);
    const waiting = [...state.waiting.values()];
    for (const each of waiting) each.isAsked = true;
    return { notices: waiting.map(({ notice }) => notice), withdrawn: [...state.withdrawn] };
  }

  told(phone: string, { shown, withdrawn }: ToldNews): void {
    const state = this.#phones.get(phone);
    if (!state) return;
    for (const id of shown) {
      const waiting = state.waiting.get(id);
      // If it was over in the meantime, it stays withdrawn until the phone has taken it back.
      if (!waiting) continue;
      state.shown.set(id, waiting.about);
      // It may have shown only the one before. Telling it twice is better than not at all.
      if (waiting.isReplacement) waiting.isReplacement = false;
      else state.waiting.delete(id);
    }
    for (const id of withdrawn) state.withdrawn.delete(id);
    for (const oldest of [...state.shown.keys()].slice(0, -MOST)) state.shown.delete(oldest);
  }

  /** Unpaired, or it no longer wants to be woken. */
  forget(phone: string): void {
    clearTimeout(this.#phones.get(phone)?.timer);
    this.#phones.delete(phone);
  }

  stop(): void {
    this.#stopped = true;
    for (const { timer } of this.#phones.values()) clearTimeout(timer);
  }

  #phone(id: string): PhoneState {
    const phone = this.#phones.get(id) ?? {
      waiting: new Map(),
      shown: new Map(),
      withdrawn: new Set(),
      retryMs: LOOK_AGAIN_MS,
    };
    this.#phones.set(id, phone);
    return phone;
  }

  #withdraw(over: string): void {
    for (const state of this.#phones.values()) {
      for (const [id, { about, isAsked, isReplacement }] of state.waiting) {
        if (about !== over) continue;
        state.waiting.delete(id);
        if (isAsked || isReplacement) state.withdrawn.add(id);
      }
      for (const [id, about] of state.shown) {
        if (about !== over) continue;
        state.shown.delete(id);
        state.withdrawn.add(id);
      }
      for (const oldest of [...state.withdrawn].slice(0, -MOST)) state.withdrawn.delete(oldest);
    }
  }

  #dropOld(state: PhoneState): void {
    const since = this.deps.clock.now() - LASTS_MS;
    for (const [id, { at }] of state.waiting) if (at < since) state.waiting.delete(id);
  }

  #soon(phone: string, wait: number): void {
    const state = this.#phones.get(phone);
    if (!state || this.#stopped) return;
    clearTimeout(state.timer);
    state.timer = setTimeout(() => {
      this.#tell(phone).catch((error: unknown) => {
        if (!this.#stopped) log.error('phones.wake_failed', error);
      });
    }, wait);
    state.timer.unref();
  }

  async #tell(phone: string): Promise<void> {
    const state = this.#phones.get(phone);
    if (!state) return;
    this.#dropOld(state);
    const unsent = () => [...state.waiting.values()].filter((each) => !each.isSent);
    if (unsent().length === 0) return;
    // Not dropped: a phone that has just lost its connection seems to be watching for a while.
    if (this.deps.isWatching(phone) || (await this.deps.isAtComputer())) {
      return this.#soon(phone, LOOK_AGAIN_MS);
    }
    await this.#dropSeen(state);
    const sending = unsent();
    if (sending.length === 0) return;
    const wakeKey = await this.deps.store.wakeKey(phone);
    if (!wakeKey) return this.forget(phone);
    for (const each of sending) each.isSent = true;
    // A relay that can't be reached is no different from one that can't reach the phone.
    const result = await this.deps.wake(wakeKey.key).catch(() => 'failed' as const);
    if (result === 'sent') {
      state.retryMs = LOOK_AGAIN_MS;
      return;
    }
    if (result === 'gone') {
      log.info('phones.wake_key_gone', {});
      if (await this.deps.store.dropWakeKey(phone, wakeKey.id)) return this.forget(phone);
      // The phone has given another key since, which hasn't been tried.
    } else {
      log.info('phones.not_woken', {});
    }
    for (const each of sending) each.isSent = false;
    this.#soon(phone, state.retryMs);
    state.retryMs = Math.min(state.retryMs * 2, LONGEST_RETRY_MS);
  }

  /**
   * What the user read on the computer meanwhile. That goes for a question at the end of a reply too,
   * because nothing says when it is answered. Approvals and tasks that wait are withdrawn instead.
   */
  async #dropSeen(state: PhoneState): Promise<void> {
    for (const [id, waiting] of state.waiting) {
      const { about, notice, types } = waiting;
      const isSeen =
        (about.startsWith('task:') && !(await this.deps.isUnread(notice.sessionId))) ||
        (about.startsWith('chat:') && !(await this.deps.hasUpdates(notice.sessionId, types)));
      // Not one that took its place while the database answered.
      if (isSeen && state.waiting.get(id) === waiting) state.waiting.delete(id);
    }
  }
}
