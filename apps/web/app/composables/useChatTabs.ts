const TABS_KEY = 'tippi.tabs';

function readTabs(): string[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(TABS_KEY) ?? '[]');
    return Array.isArray(stored) ? stored.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    // A damaged value only means no tabs are reopened.
    return [];
  }
}

/** Chats open as tabs, in order. Kept in this browser, like a browser's own tabs. */
export function useChatTabs() {
  const tabs = useState<string[]>('chat-tabs', readTabs);

  function save(next: string[]) {
    tabs.value = next;
    localStorage.setItem(TABS_KEY, JSON.stringify(next));
  }

  const open = (sessionId: string) => {
    if (!tabs.value.includes(sessionId)) save([...tabs.value, sessionId]);
  };

  /** Closes a tab; closing the one in view moves to its neighbour, or to a new chat. */
  async function close(sessionId: string, current: string | undefined) {
    const index = tabs.value.indexOf(sessionId);
    // Already closed, as a deleted chat's tab is both on the event and when its page can't load.
    if (index === -1) return;
    const next = tabs.value.filter((id) => id !== sessionId);
    save(next);
    if (sessionId !== current) return;
    const neighbour = next[Math.min(index, next.length - 1)];
    await navigateTo(neighbour ? `/chat/${neighbour}` : '/');
  }

  /** Drops tabs whose chats no longer exist. */
  const keep = (sessionIds: string[]) => save(tabs.value.filter((id) => sessionIds.includes(id)));

  return { tabs, open, close, keep };
}
