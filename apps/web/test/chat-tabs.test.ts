import type { Session } from '@tippi/protocol';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { computed } from 'vue';
import { fakePreferences } from './fake-preferences.js';

// The composable uses Nuxt auto-imports and the kept preferences; stand in for them.
let kept = fakePreferences();
const visited: string[] = [];
vi.stubGlobal('computed', computed);
vi.stubGlobal('usePreferences', () => kept);
vi.stubGlobal('onPhone', false);
vi.stubGlobal('navigateTo', async (path: string) => {
  visited.push(path);
});

const { pathTab, tabsToCollapse, useChatTabs } = await import('../app/composables/useChatTabs.js');

const chat = (id: string, archivedAt: number | null) => ({ id, archivedAt }) as Session;

describe('chat tabs', () => {
  beforeEach(() => {
    kept = fakePreferences();
    visited.length = 0;
  });

  it('closing the tab in view moves to its neighbour, and is kept for the next launch', async () => {
    const { tabs, open, close } = useChatTabs();
    for (const id of ['a', 'b', 'c']) open(id);
    await close('b', 'b');
    expect(tabs.value).toEqual(['a', 'c']);
    expect(visited).toEqual(['/chat/c']);
    expect(Object.keys(kept.preferences.value.tabs)).toEqual(['a', 'c']);
  });

  it('a deleted chat’s tab closes once, though both its event and its page close it', async () => {
    const { tabs, open, close } = useChatTabs();
    for (const id of ['a', 'b']) open(id);
    await close('b', 'b');
    // The page in view is now a's; b's page, still loading, finds b gone and closes it again.
    await close('b', 'a');
    await close('b', 'b');
    expect(tabs.value).toEqual(['a']);
    expect(visited).toEqual(['/chat/a']);
  });

  it('shows tabs in the order they were opened, and drops those of a deleted project', () => {
    kept.remember({ tabs: { b: 20, a: 10, c: 30 } });
    const { tabs, drop } = useChatTabs();
    expect(tabs.value).toEqual(['a', 'b', 'c']);
    drop((tab) => tab !== 'b');
    expect(tabs.value).toEqual(['b']);
  });

  it('keeps when each tab was last visited, in the order they were opened, until it closes', async () => {
    vi.useFakeTimers({ now: 10 });
    const { tabs, open, visitedAt, close, drop } = useChatTabs();
    for (const id of ['a', 'b', 'c']) open(id);
    vi.setSystemTime(20);
    open('a');
    vi.useRealTimers();

    expect(tabs.value).toEqual(['a', 'b', 'c']);
    expect(['a', 'b'].map(visitedAt)).toEqual([20, 10]);

    await close('a', 'b');
    drop((tab) => tab === 'b');
    expect(kept.preferences.value.tabVisits).toEqual({ c: 10 });
  });

  it('closes tabs whose chat was archived since its last visit, but not the one in view', () => {
    kept.remember({
      // `old` was open before visits were kept, and `reading` was opened from the archive.
      tabs: { old: 10, away: 10, viewed: 10, reading: 40, active: 10, 'project:p': 10 },
      tabVisits: { away: 20, viewed: 20, reading: 40, active: 20 },
    });
    const { tabs, closeArchived } = useChatTabs();
    closeArchived(
      [
        ...['old', 'away', 'viewed', 'reading', 'closed'].map((id) => chat(id, 30)),
        chat('active', null),
      ],
      'viewed',
    );
    expect(tabs.value).toEqual(['viewed', 'active', 'project:p', 'reading']);
  });

  it('keeps a chat archived while in view, once it is left and after a restart', () => {
    const { tabs, open, closeArchived } = useChatTabs();
    open('a');
    const archived = [chat('a', Date.now() + 1)];
    vi.useFakeTimers({ now: Date.now() + 10 });
    closeArchived(archived, 'a');
    // Relaunched on the new chat page, with nothing in view before.
    closeArchived(archived);
    expect(tabs.value).toEqual(['a']);
    vi.useRealTimers();
  });

  it('counts a tab as visited until it is left, and never brings back a closed one', () => {
    kept.remember({ tabs: { a: 10, b: 10 }, tabVisits: { a: 10, b: 20 } });
    const { tabs, visitedAt, closeArchived } = useChatTabs();
    closeArchived([chat('a', 15)], 'b', 'a');
    expect(tabs.value).toEqual(['a', 'b']);
    expect(visitedAt('a')).toBeGreaterThan(visitedAt('b'));

    closeArchived([], 'b', 'closed');
    expect(Object.keys(kept.preferences.value.tabVisits ?? {})).toEqual(['a', 'b']);
  });

  it('knows the tab of a page, and that other pages have none', () => {
    expect(['/chat/a', '/projects/p', '/', '/settings/projects', '/chats'].map(pathTab)).toEqual([
      'a',
      'project:p',
      undefined,
      undefined,
      undefined,
    ]);
  });
});

describe('collapsing tabs', () => {
  const tab = (id: string, visitedAt: number, selected = false) => ({
    id,
    width: 100,
    visitedAt,
    selected,
  });

  it('collapses nothing while every tab fits', () => {
    expect([...tabsToCollapse([tab('a', 1), tab('b', 2)], 200, 28)]).toEqual([]);
  });

  it('collapses those not visited for longest, and only as many as it takes', () => {
    const tabs = [tab('a', 3), tab('b', 1), tab('c', 2), tab('d', 4)];
    expect([...tabsToCollapse(tabs, 399, 28)]).toEqual(['b']);
    expect([...tabsToCollapse(tabs, 300, 28)]).toEqual(['b', 'c']);
  });

  it('never collapses the tab in view, even with no room for it', () => {
    const tabs = [tab('a', 1, true), tab('b', 2), tab('c', 3)];
    expect([...tabsToCollapse(tabs, 0, 28)]).toEqual(['b', 'c']);
  });
});
