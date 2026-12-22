import {
  type AppPreferences,
  DEFAULT_APP_PREFERENCES,
  type TextSize,
  type UpdateAppPreferences,
} from '@tippi/protocol';

/** Compact is the design's own scale; the others zoom the window up from its 13px text. */
export const TEXT_ZOOM: Record<TextSize, number> = { compact: 1, default: 14 / 13, large: 15 / 13 };

type Choice = keyof AppPreferences;

/** One queue for every caller, so changes reach the engine in the order they were made. */
let saving = Promise.resolve();
/** How many changes to each choice are on their way to the engine. */
const inFlight = new Map<Choice, number>();
/** How many changes each choice has had, to tell which changed while a read was on its way. */
const changes = new Map<Choice, number>();

const add = (counts: Map<Choice, number>, key: Choice, by: number) => {
  const count = (counts.get(key) ?? 0) + by;
  if (count === 0) counts.delete(key);
  else counts.set(key, count);
};

function keep<K extends Choice>(into: AppPreferences, from: AppPreferences, key: K) {
  into[key] = from[key];
}

/**
 * How the app looks and behaves, from Settings. The engine keeps them, since the Mac app's page
 * gets a new origin, and so empty storage, each launch (TP-309). A change shows at once, and
 * only what changed is sent, so it never overwrites the other choices.
 */
export function usePreferences() {
  const tippi = useTippi();
  const toast = useToast();
  const preferences = useState<AppPreferences>('preferences', () => DEFAULT_APP_PREFERENCES);

  /**
   * Shows what the engine keeps, except a choice the user changed while this was on its way, or
   * whose change was: the engine may have answered before that change reached it.
   */
  async function load() {
    const busy = new Set(inFlight.keys());
    const before = new Map(changes);
    const kept = await tippi.preferences.get();
    for (const key of changes.keys()) {
      if (busy.has(key) || changes.get(key) !== before.get(key)) keep(kept, preferences.value, key);
    }
    preferences.value = kept;
  }

  function preference<K extends Choice>(key: K) {
    return computed({
      get: () => preferences.value[key],
      set: (value: AppPreferences[K]) => {
        preferences.value = { ...preferences.value, [key]: value };
        const change: UpdateAppPreferences = {};
        change[key] = value;
        add(changes, key, 1);
        add(inFlight, key, 1);
        saving = saving.then(async () => {
          try {
            await tippi.preferences.update(change);
            add(inFlight, key, -1);
          } catch (error) {
            add(inFlight, key, -1);
            toast.add({
              title: 'That didn’t save',
              description: errorMessage(error),
              color: 'error',
            });
            // Back to what the engine keeps, unless a later pick is on its way. If this read fails
            // too, the toast has said so; a rejection here would stop the queue.
            await load().catch(() => undefined);
          }
        });
      },
    });
  }

  return {
    load,
    textSize: preference('textSize'),
    sendWith: preference('sendWith'),
    /** The ID of the agent a new chat starts with, or `last` for the one used last. */
    newChatAgent: preference('newChatAgent'),
  };
}
