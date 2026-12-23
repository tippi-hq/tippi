import { beforeEach, describe, expect, it, vi } from 'vitest';
import { computed, ref } from 'vue';
import { fakePreferences } from './fake-preferences.js';

// The composable uses Nuxt auto-imports and the kept preferences; stand in for them.
let kept = fakePreferences();
vi.stubGlobal('computed', computed);
vi.stubGlobal('usePreferences', () => kept);

const { CHAT_MIN, PANE_MIN, fitPaneWidth, usePaneWidth } = await import(
  '../app/composables/usePaneWidth.js'
);

describe('side panel width', () => {
  beforeEach(() => {
    kept = fakePreferences();
  });

  it('grows until the chat beside it is at its narrowest, and shrinks no further than its own', () => {
    expect(fitPaneWidth(700, 1200)).toBe(700);
    expect(fitPaneWidth(1100, 1200)).toBe(1200 - CHAT_MIN);
    expect(fitPaneWidth(100, 1200)).toBe(PANE_MIN);
    expect(fitPaneWidth(500, 400)).toBe(PANE_MIN);
  });

  it('keeps the width the user set on every tab, across restarts', () => {
    const tab = ref('browser');
    const { width } = usePaneWidth(tab);
    expect(width.value).toBe(560);
    tab.value = 'artifacts';
    expect(width.value).toBe(360);
    width.value = 700;
    tab.value = 'browser';
    expect(width.value).toBe(700);
    expect(kept.preferences.value.paneWidth).toBe(700);
  });

  it('goes back to the usual width of each tab', () => {
    const tab = ref('browser');
    const { width, reset } = usePaneWidth(tab);
    expect(width.value).toBe(560);
    width.value = 1000;
    reset();
    expect(width.value).toBe(560);
    tab.value = 'files';
    expect(width.value).toBe(360);
    expect(kept.preferences.value.paneWidth).toBeNull();
  });
});
