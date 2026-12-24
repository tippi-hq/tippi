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

/** Chats and project pages open as tabs, in the order they were opened. Kept across restarts. */
export function useChatTabs() {
  const { preferences, remember } = usePreferences();
  const tabs = computed(() =>
    Object.entries(preferences.value.tabs)
      .toSorted(([, a], [, b]) => a - b)
      .map(([tab]) => tab),
  );

  // A phone shows one chat at a time, and what it opens isn't open on the computer.
  const open = (tab: string) => {
    if (onPhone) return;
    if (!tabs.value.includes(tab)) remember({ tabs: { [tab]: Date.now() } });
  };

  /** Closes a tab; closing the one in view moves to its neighbour, or to a new chat. */
  async function close(tab: string, current: string | undefined) {
    if (onPhone) {
      if (tab === current) await navigateTo('/chats', { replace: true });
      return;
    }
    const index = tabs.value.indexOf(tab);
    // Already closed, as a deleted chat's tab is both on the event and when its page can't load.
    if (index === -1) return;
    const next = tabs.value.filter((id) => id !== tab);
    remember({ tabs: { [tab]: null } });
    if (tab !== current) return;
    const neighbour = next[Math.min(index, next.length - 1)];
    await navigateTo(neighbour ? tabPath(neighbour) : '/');
  }

  /** Drops tabs whose chat or project is gone, e.g. with a deleted project. */
  const drop = (gone: (tab: string) => boolean) => {
    const dropped = tabs.value.filter(gone);
    if (dropped.length) remember({ tabs: Object.fromEntries(dropped.map((tab) => [tab, null])) });
  };

  return { tabs, open, close, drop };
}
