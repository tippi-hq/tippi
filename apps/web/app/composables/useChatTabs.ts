import type { Session } from '@tippi/protocol';

const PROJECT_TAB = 'project:';

/** A project page's tab, beside the chats' own. */
export const projectTab = (projectId: string) => `${PROJECT_TAB}${projectId}`;

/** The page a tab shows: a chat, or a project's page. */
export function tabPath(tab: string): string {
  return tab.startsWith(PROJECT_TAB)
    ? `/projects/${tab.slice(PROJECT_TAB.length)}`
    : `/chat/${tab}`;
}

/** The tab that shows the page at `path`, if it is a chat's or a project's. */
export function pathTab(path: string): string | undefined {
  const [, page, id] = /^\/(chat|projects)\/([^/]+)$/.exec(path) ?? [];
  return id && page === 'projects' ? projectTab(id) : id;
}

/** The project a tab is the page of, if it is one. */
export const tabProject = (tab: string) =>
  tab.startsWith(PROJECT_TAB) ? tab.slice(PROJECT_TAB.length) : undefined;

/**
 * The tabs to collapse so that all fit in `room`, longest unvisited first and never the one in
 * view (TP-350). Widths are in px, each with the gap after the tab.
 */
export function tabsToCollapse(
  tabs: readonly { id: string; width: number; visitedAt: number; selected: boolean }[],
  room: number,
  collapsedWidth: number,
): Set<string> {
  const collapsed = new Set<string>();
  let total = tabs.reduce((sum, tab) => sum + tab.width, 0);
  for (const tab of tabs.toSorted((a, b) => a.visitedAt - b.visitedAt)) {
    if (total <= room) break;
    if (tab.selected) continue;
    collapsed.add(tab.id);
    total -= tab.width - collapsedWidth;
  }
  return collapsed;
}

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
    const now = Date.now();
    const added = tabs.value.includes(tab) ? {} : { tabs: { [tab]: now } };
    remember({ ...added, tabVisits: { [tab]: now } });
  };

  /** When a tab was last visited; if it was open before visits were kept, when it was opened. */
  const visitedAt = (tab: string) =>
    preferences.value.tabVisits?.[tab] ?? preferences.value.tabs[tab] ?? 0;

  const forget = (gone: string[]) => {
    const removed = Object.fromEntries(gone.map((tab) => [tab, null]));
    remember({ tabs: removed, tabVisits: removed });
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
    forget([tab]);
    if (tab !== current) return;
    const neighbour = next[Math.min(index, next.length - 1)];
    await navigateTo(neighbour ? tabPath(neighbour) : '/');
  }

  /** Drops tabs whose chat or project is gone, e.g. with a deleted project. */
  const drop = (gone: (tab: string) => boolean) => {
    const dropped = tabs.value.filter(gone);
    if (dropped.length) forget(dropped);
  };

  /**
   * For when the tab in view or the chats change: closes the tabs of chats archived since they were
   * last visited, by another app or for lack of activity. The one in view stays, after it is left
   * too, and so does an archived chat opened to be read.
   */
  function closeArchived(sessions: readonly Session[], current?: string, previous?: string) {
    // The tabs are the computer's, and a phone doesn't know which one is in view there.
    if (onPhone) return;
    // Visited until now: what happened to its chat before was seen.
    const visited = (tab: string) => {
      if (tabs.value.includes(tab)) remember({ tabVisits: { [tab]: Date.now() } });
    };
    if (previous && previous !== current) visited(previous);
    const archivedAt = new Map(sessions.map((session) => [session.id, session.archivedAt]));
    const isArchived = (tab: string) => (archivedAt.get(tab) ?? 0) > visitedAt(tab);
    if (current && isArchived(current)) visited(current);
    drop((tab) => tab !== current && isArchived(tab));
  }

  return { tabs, open, visitedAt, close, drop, closeArchived };
}
