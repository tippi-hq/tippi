import type { Session } from '@tippi/protocol';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { computed } from 'vue';
import { fakePreferences } from './fake-preferences.js';

// The page runs in a phone app. Nuxt's auto-imports are stood in for.
let kept = fakePreferences();
const navigateTo = vi.fn();
vi.stubGlobal('computed', computed);
vi.stubGlobal('usePreferences', () => kept);
vi.stubGlobal('navigateTo', navigateTo);
vi.stubGlobal('defineNuxtRouteMiddleware', (middleware: unknown) => middleware);
vi.stubGlobal('onPhone', true);

const { useChatTabs } = await import('../app/composables/useChatTabs.js');

describe('on a phone', () => {
  beforeEach(() => {
    kept = fakePreferences();
    navigateTo.mockClear();
  });

  it('opens on the chats, and on a new chat only when asked for one', async () => {
    vi.resetModules();
    const { default: middleware } = await import('../app/middleware/phone.global.js');
    const go = middleware as unknown as (to: { path: string }) => unknown;
    go({ path: '/' });
    expect(navigateTo).toHaveBeenCalledExactlyOnceWith('/chats', { replace: true });
    go({ path: '/' });
    expect(navigateTo).toHaveBeenCalledOnce();
  });

  it('opens a chat it was sent to straight away', async () => {
    vi.resetModules();
    const { default: middleware } = await import('../app/middleware/phone.global.js');
    (middleware as unknown as (to: { path: string }) => unknown)({ path: '/chat/a' });
    expect(navigateTo).not.toHaveBeenCalled();
  });

  it('leaves the computer’s tabs alone', async () => {
    const { tabs, open, close } = useChatTabs();
    open('a');
    expect(tabs.value).toEqual([]);
    await close('b', 'a');
    expect(navigateTo).not.toHaveBeenCalled();
  });

  it('leaves the tabs of archived chats to the computer too', () => {
    kept.remember({ tabs: { a: 10 } });
    const { tabs, closeArchived } = useChatTabs();
    closeArchived([{ id: 'a', archivedAt: 20 } as Session]);
    expect(tabs.value).toEqual(['a']);
  });

  it('goes back to the chats when the one in view is deleted', async () => {
    await useChatTabs().close('a', 'a');
    expect(navigateTo).toHaveBeenCalledExactlyOnceWith('/chats', { replace: true });
  });
});
