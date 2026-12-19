import { beforeEach, describe, expect, it, vi } from 'vitest';
import { type Ref, ref } from 'vue';

// The composable uses Nuxt auto-imports and the browser's storage; stand in for them.
const states = new Map<string, Ref<unknown>>();
const stored = new Map<string, string>();
const visited: string[] = [];
vi.stubGlobal('useState', (key: string, init: () => unknown) => {
  if (!states.has(key)) states.set(key, ref(init()));
  return states.get(key);
});
vi.stubGlobal('localStorage', {
  getItem: (key: string) => stored.get(key) ?? null,
  setItem: (key: string, value: string) => stored.set(key, value),
});
vi.stubGlobal('navigateTo', async (path: string) => {
  visited.push(path);
});

const { useChatTabs } = await import('../app/composables/useChatTabs.js');

describe('chat tabs', () => {
  beforeEach(() => {
    states.clear();
    stored.clear();
    visited.length = 0;
  });

  it('closing the tab in view moves to its neighbour, and is kept for the next launch', async () => {
    const { tabs, open, close } = useChatTabs();
    for (const id of ['a', 'b', 'c']) open(id);
    await close('b', 'b');
    expect(tabs.value).toEqual(['a', 'c']);
    expect(visited).toEqual(['/chat/c']);
    expect(JSON.parse(stored.get('tippi.tabs') ?? '')).toEqual(['a', 'c']);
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
});
