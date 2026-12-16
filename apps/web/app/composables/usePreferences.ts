/** Choices that only change how this window looks and behaves, kept in the browser's storage. */
const TEXT_SIZES = ['compact', 'default', 'large'] as const;
export type TextSize = (typeof TEXT_SIZES)[number];
/** Compact is the design's own scale; the others zoom the window up from its 13px text. */
export const TEXT_ZOOM: Record<TextSize, number> = { compact: 1, default: 14 / 13, large: 15 / 13 };

const SEND_KEYS = ['enter', 'meta-enter'] as const;
export type SendKey = (typeof SEND_KEYS)[number];

/** A stored choice. Anything stored that isn't one of `allowed` reads as `fallback`. */
function preference<T extends string>(key: string, allowed: readonly T[] | 'any', fallback: T) {
  const state = useState<T>(key, () => {
    const stored = localStorage.getItem(key);
    if (allowed === 'any') return (stored as T | null) ?? fallback;
    return allowed.find((each) => each === stored) ?? fallback;
  });
  return computed({
    get: () => state.value,
    set: (value: T) => {
      state.value = value;
      localStorage.setItem(key, value);
    },
  });
}

export function usePreferences() {
  return {
    textSize: preference('tippi.text-size', TEXT_SIZES, 'compact'),
    sendWith: preference('tippi.send-with', SEND_KEYS, 'enter'),
    /** The ID of the agent a new chat starts with, or `last` for the one used last. */
    newChatAgent: preference<string>('tippi.new-chat-agent', 'any', 'last'),
  };
}
