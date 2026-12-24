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

const { useChatTabs } = await import('../app/composables/useChatTabs.js');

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
});
