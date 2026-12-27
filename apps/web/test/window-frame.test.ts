import { afterAll, describe, expect, it, vi } from 'vitest';
import { nextTick, ref, watch, watchEffect } from 'vue';
import { shellHandler } from '../app/composables/shell.js';

// The composable uses Nuxt auto-imports; stand in for them.
vi.stubGlobal('watch', watch);
vi.stubGlobal('watchEffect', watchEffect);
vi.stubGlobal('shellHandler', shellHandler);
vi.stubGlobal('useColorMode', () => ref('dark'));
afterAll(() => vi.unstubAllGlobals());

const { useWindowFrame } = await import('../app/composables/useWindowFrame.js');

/** A page in the app for `shell`. Gives the styles that the window frame sets on it. */
function openPage(shell: string, window: object) {
  const style = new Map<string, string>();
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', {
    documentElement: {
      dataset: { shell },
      style: { setProperty: (name: string, value: string) => style.set(name, value) },
    },
    addEventListener: () => {},
  });
  return style;
}

describe('the page’s top row as a title bar', () => {
  it('leaves room for the window buttons on Linux and Windows', async () => {
    const postMessage = vi.fn(async () => ({ start: 0, end: 120 }));
    const style = openPage('linux', { tippiShell: { window: { postMessage } } });
    useWindowFrame(() => 1);
    await nextTick();
    expect(style.get('--window-end')).toBe('120px');
  });

  it('is left to the Mac app, whose own `window` handler takes drags and never answers', async () => {
    const postMessage = vi.fn();
    const style = openPage('mac', { webkit: { messageHandlers: { window: { postMessage } } } });
    useWindowFrame(() => 1);
    await nextTick();
    expect(postMessage).not.toHaveBeenCalled();
    expect(style.size).toBe(0);
  });
});
