import type { PhoneLink } from '@tippi/sdk';
import { fetchThrough } from '@tippi/sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { askForPermission, useAppNotifications } from '../app/composables/useAppNotifications.js';

/** What the phone's own app does when the page asks. */
let permission: string | undefined;
const asked: string[] = [];
const link: PhoneLink = {
  onmessage: null,
  postMessage(text) {
    const { type, id, ask } = JSON.parse(text);
    asked.push(ask);
    if (ask === 'request') permission = 'granted';
    if (permission) link.onmessage?.({ data: JSON.stringify({ type, id, ask, permission }) });
  },
};
vi.stubGlobal('window', globalThis);
vi.stubGlobal('tippiPhone', link);
fetchThrough(link);

describe('notifications on a phone', () => {
  beforeEach(() => {
    asked.length = 0;
  });

  it('has the app ask the user, once', async () => {
    permission = 'undetermined';
    const shown: string[] = [];
    await askForPermission(useAppNotifications(), (state) => shown.push(state));
    await askForPermission(useAppNotifications(), (state) => shown.push(state));
    expect(shown).toEqual(['asking', 'allowed']);
    expect(asked).toEqual(['permission', 'request', 'permission']);
  });

  it('asks nothing in an app that can’t notify', async () => {
    permission = undefined;
    vi.useFakeTimers();
    const shown: string[] = [];
    const done = askForPermission(useAppNotifications(), (state) => shown.push(state));
    await vi.runAllTimersAsync();
    await done;
    vi.useRealTimers();
    expect(shown).toEqual([]);
    expect(asked).toEqual(['permission']);
  });
});
