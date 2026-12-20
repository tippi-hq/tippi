import { beforeEach, describe, expect, it, vi } from 'vitest';
import { computed, type Ref, ref } from 'vue';

// The composable uses Nuxt auto-imports and the browser's storage; stand in for them.
const states = new Map<string, Ref<unknown>>();
const stored = new Map<string, string>();
vi.stubGlobal('useState', (key: string, init: () => unknown) => {
  if (!states.has(key)) states.set(key, ref(init()));
  return states.get(key);
});
vi.stubGlobal('computed', computed);
vi.stubGlobal('localStorage', {
  getItem: (key: string) => stored.get(key) ?? null,
  setItem: (key: string, value: string) => stored.set(key, value),
  removeItem: (key: string) => stored.delete(key),
});

const { CHAT_MIN, PANE_MIN, fitPaneWidth, usePaneWidth } = await import(
  '../app/composables/usePaneWidth.js'
);

describe('side panel width', () => {
  beforeEach(() => {
    states.clear();
    stored.clear();
  });

  it('grows until the chat beside it is at its narrowest, and shrinks no further than its own', () => {
    expect(fitPaneWidth(700, 1200)).toBe(700);
    expect(fitPaneWidth(1100, 1200)).toBe(1200 - CHAT_MIN);
    expect(fitPaneWidth(100, 1200)).toBe(PANE_MIN);
    expect(fitPaneWidth(500, 400)).toBe(PANE_MIN);
  });

  it('keeps the width the user set on every tab, across reloads', () => {
    const tab = ref('browser');
    const { width } = usePaneWidth(tab);
    expect(width.value).toBe(560);
    tab.value = 'artifacts';
    expect(width.value).toBe(360);
    width.value = 700;
    tab.value = 'browser';
    expect(width.value).toBe(700);

    states.clear();
    expect(usePaneWidth(ref('terminal')).width.value).toBe(700);
  });

  it('goes back to the usual width of each tab, and ignores a stored width it can’t use', () => {
    stored.set('tippi.pane-width', 'wide');
    const tab = ref('browser');
    const { width, reset } = usePaneWidth(tab);
    expect(width.value).toBe(560);
    width.value = 1000;
    reset();
    expect(width.value).toBe(560);
    tab.value = 'files';
    expect(width.value).toBe(360);
    expect(stored.has('tippi.pane-width')).toBe(false);
  });
});
