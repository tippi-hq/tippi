const TABS_KEY = 'tippi.tabs';
const PROJECT_TAB = 'project:';

/** A project page's tab, beside the chats' own. */
export const projectTab = (projectId: string) => `${PROJECT_TAB}${projectId}`;

/** The page a tab shows: a chat, or a project's page. */
export function tabPath(tab: string): string {
  return tab.startsWith(PROJECT_TAB)
    ? `/projects/${tab.slice(PROJECT_TAB.length)}`
    : `/chat/${tab}`;
}

/** The project a tab is the page of, if it is one. */
export const tabProject = (tab: string) =>
  tab.startsWith(PROJECT_TAB) ? tab.slice(PROJECT_TAB.length) : undefined;

function readTabs(): string[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(TABS_KEY) ?? '[]');
    return Array.isArray(stored) ? stored.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    // A damaged value only means no tabs are reopened.
    return [];
  }
}

/** Chats and project pages open as tabs, in order. Kept in this browser, like a browser's own tabs. */
export function useChatTabs() {
  const tabs = useState<string[]>('chat-tabs', readTabs);

  function save(next: string[]) {
    tabs.value = next;
    localStorage.setItem(TABS_KEY, JSON.stringify(next));
  }

  const open = (tab: string) => {
    if (!tabs.value.includes(tab)) save([...tabs.value, tab]);
  };

  /** Closes a tab; closing the one in view moves to its neighbour, or to a new chat. */
  async function close(tab: string, current: string | undefined) {
    const index = tabs.value.indexOf(tab);
    // Already closed, as a deleted chat's tab is both on the event and when its page can't load.
    if (index === -1) return;
    const next = tabs.value.filter((id) => id !== tab);
    save(next);
    if (tab !== current) return;
    const neighbour = next[Math.min(index, next.length - 1)];
    await navigateTo(neighbour ? tabPath(neighbour) : '/');
  }

  /** Drops tabs whose chat or project is gone, e.g. with a deleted project. */
  const drop = (gone: (tab: string) => boolean) => save(tabs.value.filter((tab) => !gone(tab)));

  return { tabs, open, close, drop };
}
