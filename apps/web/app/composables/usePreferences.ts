import {
  type AppPreferences,
  changePreferences,
  DEFAULT_APP_PREFERENCES,
  mergeChanges,
  type TextSize,
  UpdateAppPreferences,
} from '@tippi/protocol';
import { TippiApiError } from '@tippi/sdk';

/** Compact is the design's own scale; the others zoom the window up from its 13px text. */
export const TEXT_ZOOM: Record<TextSize, number> = { compact: 1, default: 14 / 13, large: 15 / 13 };

type Setting = 'theme' | 'textSize' | 'sendWith' | 'newChatAgent';

/** One queue for every caller, so changes reach the engine in the order they were made. */
let saving = Promise.resolve();
/** Changes on their way to the engine, oldest first. */
const unsaved = new Set<UpdateAppPreferences>();
/** A phone ends the app soon after it is put away, or is out of reach: it keeps these itself. */
const UNSENT = 'tippi-unsent-preferences';
/** Where the user left off since the last save: sent as one, once the changes before it are. */
let waiting: UpdateAppPreferences | undefined = onPhone ? unsentBefore() : undefined;

function unsentBefore(): UpdateAppPreferences | undefined {
  try {
    return UpdateAppPreferences.parse(JSON.parse(localStorage.getItem(UNSENT) ?? ''));
  } catch {
    // There was none.
    return undefined;
  }
}

function keepUnsent(change: UpdateAppPreferences | undefined) {
  if (!onPhone) return;
  try {
    if (change) localStorage.setItem(UNSENT, JSON.stringify(change));
    else localStorage.removeItem(UNSENT);
  } catch (error) {
    // The phone is full. It is still in this page.
    console.warn('preferences.keep_failed', errorMessage(error));
  }
}
/** For each read on its way, the changes its answer may be missing. */
const reads = new Set<Set<UpdateAppPreferences>>();

/**
 * How the app looks and behaves, from Settings, and where the user left off in it. The engine
 * keeps them, since the Mac app's page gets a new origin, and so empty storage, each launch
 * (TP-309, TP-312). A change shows at once, and only what changed is sent, so it never
 * overwrites the rest.
 */
export function usePreferences() {
  const tippi = useTippi();
  const toast = useToast();
  const preferences = useState<AppPreferences>('preferences', () => DEFAULT_APP_PREFERENCES);

  async function save(change: UpdateAppPreferences) {
    const kept = await tippi.preferences.update(change);
    // What a phone opens with when the computer is off.
    if (onPhone)
      await savedAnswers.put('/v1/preferences', JSON.stringify(kept)).catch(() => undefined);
  }

  /** Shows what the engine keeps, with the changes it may not have had yet when it answered. */
  async function load() {
    const missing = new Set(waiting ? [...unsaved, waiting] : unsaved);
    reads.add(missing);
    try {
      const kept = await tippi.preferences.get();
      preferences.value = [...missing].reduce(changePreferences, kept);
    } finally {
      reads.delete(missing);
    }
  }

  /** Shows a change at once, in what a read on its way brings back too. */
  function show(change: UpdateAppPreferences) {
    preferences.value = changePreferences(preferences.value, change);
    for (const changes of reads) changes.add(change);
  }

  /** A choice in Settings: one that doesn't save goes back to what the engine keeps, and says so. */
  function setting<K extends Setting>(key: K) {
    return computed({
      get: () => preferences.value[key],
      set: (value: AppPreferences[K]) => {
        const change: UpdateAppPreferences = {};
        change[key] = value;
        show(change);
        unsaved.add(change);
        saving = saving.then(async () => {
          try {
            await save(change);
            unsaved.delete(change);
          } catch (error) {
            for (const changes of [unsaved, ...reads]) changes.delete(change);
            toast.add({
              title: 'That didn’t save',
              description: errorMessage(error),
              color: 'error',
            });
            // If this read fails too, the toast has said so; a rejection here would stop the queue.
            await load().catch(() => undefined);
          }
        });
      },
    });
  }

  /**
   * Remembers where the user left off: tabs, drafts and the like. They didn't ask for it, so when
   * it doesn't save the window just goes on as it is, and it goes with the next change.
   */
  function remember(change: UpdateAppPreferences) {
    show(change);
    waiting = waiting ? mergeChanges(waiting, change) : change;
    keepUnsent([...unsaved, waiting].reduce(mergeChanges));
    saving = saving.then(flush);
  }

  /** Sends what is waiting. A page about to go calls it: it won't be there when its turn comes. */
  async function flush() {
    if (!waiting) return;
    const change = waiting;
    waiting = undefined;
    unsaved.add(change);
    try {
      await save(change);
    } catch (error) {
      console.warn('preferences.save_failed', errorMessage(error));
      // Refused, it would be again; anything else may work next time.
      if (!(error instanceof TippiApiError && error.status < 500)) {
        waiting = waiting ? mergeChanges(change, waiting) : change;
      }
    } finally {
      unsaved.delete(change);
      keepUnsent(waiting);
    }
  }

  return {
    load,
    theme: setting('theme'),
    textSize: setting('textSize'),
    sendWith: setting('sendWith'),
    /** The ID of the agent a new chat starts with, or `last` for the one used last. */
    newChatAgent: setting('newChatAgent'),
    /** All of them as they are now, to read what `remember` keeps. */
    preferences: readonly(preferences),
    remember,
    flush,
  };
}
